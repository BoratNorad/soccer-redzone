import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toEmbed } from '../../../shared/embed';
import type { BoardMatch, BoardPayload, StreamRef } from '../../../shared/types';
import { dayPrefix } from '../lib/board';
import { type RzSettings, useFeedCtx } from '../lib/feed';
import { statusText } from '../lib/format';
import { type AdminView, type ImportPlan, MAX_STREAMS, type StreamMap, adminList, buildExport, newStreamId, parseImport, sameStreams } from '../lib/mappings';

const KEY = 'srz-admin-pw';

async function api<T>(path: string, pw: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/admin${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-admin-password': pw, ...(init.headers ?? {}) },
    });
  } catch {
    throw new Error('Couldn’t reach the server. It may be waking up; try again in a moment.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? (res.status >= 502 ? 'The server is waking up; try again in a moment.' : `HTTP ${res.status}`));
  return body as T;
}

export function Admin() {
  const [pw, setPw] = useState(() => sessionStorage.getItem(KEY) ?? '');
  const [authed, setAuthed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const login = useCallback(async (candidate: string) => {
    setBusy(true);
    try {
      await api('/check', candidate);
      sessionStorage.setItem(KEY, candidate);
      setPw(candidate);
      setAuthed(true);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
      setAuthed(false);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (pw) void login(pw);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!authed) {
    return (
      <div className="page" style={{ maxWidth: 420 }}>
        <h1 className="page-title">Admin</h1>
        <form
          className="signin"
          onSubmit={(e) => {
            e.preventDefault();
            void login(pw);
          }}
        >
          <label htmlFor="admin-pw">Admin password</label>
          <div>
            <input id="admin-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
            <button className="btn primary" disabled={busy || !pw}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </div>
        </form>
        {err && (
          <div className="notice err" role="alert">
            {err}
          </div>
        )}
      </div>
    );
  }
  return (
    <AdminPanel
      pw={pw}
      onLogout={() => {
        sessionStorage.removeItem(KEY);
        setAuthed(false);
        setPw('');
      }}
    />
  );
}

const NONE: StreamRef[] = [];
const VIEWS: [AdminView, string][] = [
  ['all', 'All'],
  ['live', 'Live'],
  ['todo', 'Needs a stream'],
  ['mapped', 'Has a stream'],
];

function AdminPanel({ pw, onLogout }: { pw: string; onLogout: () => void }) {
  const feed = useFeedCtx();
  const url = useMemo(() => new URLSearchParams(window.location.search), []);
  const [sim, setSim] = useState(url.get('sim') === '1');
  const [simBoard, setSimBoard] = useState<BoardPayload | null>(null);
  const [streams, setStreams] = useState<StreamMap | null>(null);
  const [drafts, setDrafts] = useState<StreamMap>({}); // unsaved edits; kept while a row is filtered out
  const [lost, setLost] = useState<StreamMap | null>(null); // mappings a restarted server forgot
  const [err, setErr] = useState<string | null>(null);
  const [query, setQuery] = useState(url.get('find') ?? '');
  const [view, setView] = useState<AdminView>('all');
  const known = useRef<StreamMap>({});

  // The page's own feed serves whichever board matches its URL; the other kind is fetched.
  const board = feed.board?.sim === sim ? feed.board : sim ? simBoard : null;
  useEffect(() => {
    if (!sim || feed.board?.sim) return;
    let on = true;
    const get = () =>
      fetch('/api/board?sim=1')
        .then((r) => r.json())
        .then((b) => on && setSimBoard(b))
        .catch(() => {});
    void get();
    const iv = setInterval(get, 10_000);
    return () => {
      on = false;
      clearInterval(iv);
    };
  }, [sim, feed.board?.sim]);

  // Reload on every reconnect: a restarted server comes back with no mappings.
  useEffect(() => {
    let on = true;
    api<StreamMap>('/streams', pw)
      .then((s) => {
        if (!on) return;
        const had = Object.keys(known.current).length;
        if (had && !Object.keys(s).length) setLost(known.current);
        known.current = s;
        setStreams(s);
        setErr(null);
      })
      .catch((e: Error) => on && setErr(e.message));
    return () => {
      on = false;
    };
  }, [pw, feed.epoch]);

  const all = board?.matches ?? [];
  const map = streams ?? {};
  // Keep the order still while scores and volumes move, so a row never jumps away mid-paste.
  const orderKey = JSON.stringify([all.map((m) => m.id + m.state).sort(), query, view, view === 'all' || view === 'live' ? 0 : Object.keys(map)]);
  const ids = useMemo(() => adminList(all, map, view, query).map((m) => m.id), [orderKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId = new Map(all.map((m) => [m.id, m]));
  const shown = ids.map((id) => byId.get(id)).filter((m): m is BoardMatch => !!m);
  const dirty = Object.keys(drafts).filter((id) => !sameStreams(drafts[id], map[id] ?? NONE));
  const hiddenDirty = dirty.filter((id) => !ids.includes(id)).length;
  const offBoard = Object.keys(map).filter((id) => map[id].length && !byId.has(id)).length;

  useEffect(() => {
    if (!dirty.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty.length]);

  const put = async (id: string, list: StreamRef[]) => {
    const res = await api<{ streams: StreamRef[] }>(`/streams/${encodeURIComponent(id)}`, pw, { method: 'PUT', body: JSON.stringify({ streams: list }) });
    known.current = { ...known.current, [id]: res.streams };
    if (!res.streams.length) delete known.current[id];
    setStreams(known.current);
    setDrafts(({ [id]: _, ...rest }) => rest);
  };

  return (
    <div className="page admin">
      <div className="admin-head">
        <h1 className="page-title">Admin</h1>
        <a className="btn" href="/debug/unmatched" target="_blank" rel="noreferrer">
          Unmatched fixtures ↗
        </a>
        <button className="btn" onClick={onLogout}>
          Sign out
        </button>
      </div>

      <div className="section-title">
        <h2>Streams</h2>
      </div>
      <Backup pw={pw} streams={map} matches={all} put={put} lost={lost} onLostDone={() => setLost(null)} loaded={!!streams} />

      <details className="help">
        <summary>What can I paste, and what is the delay?</summary>
        <p>
          Paste a YouTube link (watch, youtu.be, live or channel/live), a Twitch channel or video, or any embeddable page you have the rights to use. <b>Delay</b> is how many
          seconds the stream runs behind the live data. RedZone waits that long before cutting, so it never spoils a goal. To measure it, compare when a goal shows on the
          board with when you see it on the stream.
        </p>
      </details>

      <div className="admin-tools">
        <input type="search" aria-label="Search matches" placeholder="Search team or league" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="chips" role="group" aria-label="Show">
          {VIEWS.map(([v, label]) => (
            <button key={v} className="chip" aria-pressed={view === v} onClick={() => setView(v)}>
              {label} <span className="count">{adminList(all, map, v, '').length}</span>
            </button>
          ))}
        </div>
        <label className="small muted check">
          <input type="checkbox" checked={sim} onChange={(e) => setSim(e.target.checked)} /> Simulation matches
        </label>
      </div>
      {err && (
        <div className="notice err" role="alert">
          {err}
        </div>
      )}
      {hiddenDirty > 0 && <div className="notice small">{hiddenDirty} unsaved edit(s) are hidden by the search or filter.</div>}
      {!board ? (
        <div className="empty slim">Loading matches…</div>
      ) : (
        shown.length === 0 && (
          <div className="empty slim">
            {all.length === 0 ? (
              'No matches on the board.'
            ) : (
              <>
                No match fits.{' '}
                <button
                  className="link"
                  onClick={() => {
                    setQuery('');
                    setView('all');
                  }}
                >
                  Show all {all.length}
                </button>
              </>
            )}
          </div>
        )
      )}
      <div className="admin-list">
        {streams &&
          shown.map((m) => (
            <StreamRow
              key={m.id}
              m={m}
              now={feed.serverNow()}
              saved={map[m.id] ?? NONE}
              draft={drafts[m.id]}
              onEdit={(list) => setDrafts((d) => ({ ...d, [m.id]: list }))}
              onSave={(list) => put(m.id, list)}
            />
          ))}
      </div>
      {offBoard > 0 && <p className="small muted">{offBoard} saved mapping(s) belong to matches that aren’t on the board now. They are included in the export.</p>}

      <SettingsForm pw={pw} />
      <AliasForm pw={pw} />
    </div>
  );
}

/** Export/import, with the warning that explains why it matters. */
function Backup({
  pw,
  streams,
  matches,
  put,
  lost,
  onLostDone,
  loaded,
}: {
  pw: string;
  streams: StreamMap;
  matches: BoardMatch[];
  put: (id: string, list: StreamRef[]) => Promise<void>;
  lost: StreamMap | null;
  onLostDone: () => void;
  loaded: boolean;
}) {
  const file = useRef<HTMLInputElement>(null);
  const [plan, setPlan] = useState<(ImportPlan & { name: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const count = Object.values(streams).filter((l) => l.length).length;

  const doExport = async () => {
    try {
      // Ask the server, so the file holds what is really saved there.
      const fresh = await api<StreamMap>('/streams', pw);
      const blob = new Blob([JSON.stringify(buildExport(fresh, matches), null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `redzone-streams-${new Date().toLocaleDateString('en-CA')}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      setMsg({ ok: true, text: `Exported ${Object.keys(fresh).length} match(es) to ${a.download}` });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  const apply = async (entries: ImportPlan['entries']) => {
    const failed: string[] = [];
    for (const [i, e] of entries.entries()) {
      setBusy(`Importing ${i + 1} of ${entries.length}…`);
      try {
        await put(e.id, e.streams);
      } catch (x) {
        failed.push(`${e.match ?? e.id}: ${(x as Error).message}`);
      }
    }
    setBusy(null);
    setPlan(null);
    if (!failed.length) onLostDone();
    setMsg(failed.length ? { ok: false, text: `${entries.length - failed.length} imported, ${failed.length} failed. ${failed.slice(0, 3).join('; ')}` } : { ok: true, text: `Imported ${entries.length} match(es)` });
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setMsg(null);
    try {
      if (f.size > 1_000_000) throw new Error('That file is too big to be a mappings export.');
      setPlan({ ...parseImport(await f.text()), name: f.name });
    } catch (e) {
      setPlan(null);
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  const replaces = plan?.entries.filter((e) => streams[e.id]?.length).length ?? 0;
  const lostEntries = lost ? Object.entries(lost).map(([id, s]) => ({ id, streams: s })) : [];
  return (
    <div className="backup">
      <p>
        <b>Keep a copy.</b> On Render’s free plan the server forgets every mapping when it sleeps, restarts or is redeployed. Export after you finish, and import the file if
        they disappear.
      </p>
      <div className="backup-actions">
        <button className="btn" onClick={doExport} disabled={!count || !!busy}>
          Export{count ? ` ${count}` : ''}
        </button>
        <button className="btn" onClick={() => file.current?.click()} disabled={!!busy || !loaded}>
          Import file
        </button>
        <input
          ref={file}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            void onFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <span role="status" className={`small ${msg && !msg.ok ? 'bad' : 'muted'}`}>
          {busy ?? msg?.text ?? (loaded && !count ? 'No mappings on the server.' : '')}
        </span>
      </div>
      {lostEntries.length > 0 && !busy && (
        <div className="notice warnbox">
          The server restarted and lost {lostEntries.length} mapping(s). This page still has them.
          <div className="backup-actions">
            <button className="btn primary" onClick={() => void apply(lostEntries)}>
              Put them back
            </button>
            <button className="btn" onClick={onLostDone}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {plan && !busy && (
        <div className="notice">
          {plan.entries.length ? (
            <>
              <b>{plan.name}</b> has streams for {plan.entries.length} match(es)
              {replaces > 0 && `; ${replaces} of them will replace what is saved now`}.
              <details>
                <summary>See what’s in it</summary>
                <ul>
                  {plan.entries.map((e) => (
                    <li key={e.id}>
                      {e.match ?? `Match ${e.id}`}: {e.streams.map((s) => new URL(s.url).hostname).join(', ')}
                    </li>
                  ))}
                </ul>
              </details>
            </>
          ) : (
            <>Nothing to import in {plan.name}.</>
          )}
          {plan.problems.length > 0 && (
            <ul className="bad">
              {plan.problems.slice(0, 6).map((p) => (
                <li key={p}>Skipping {p}</li>
              ))}
              {plan.problems.length > 6 && <li>and {plan.problems.length - 6} more</li>}
            </ul>
          )}
          <div className="backup-actions">
            {plan.entries.length > 0 && (
              <button className="btn primary" onClick={() => void apply(plan.entries)}>
                Import {plan.entries.length}
              </button>
            )}
            <button className="btn" onClick={() => setPlan(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const KIND_NAME = { youtube: 'YouTube', twitch: 'Twitch', iframe: 'Web page' } as const;

function StreamRow({
  m,
  now,
  saved,
  draft,
  onEdit,
  onSave,
}: {
  m: BoardMatch;
  now: number;
  saved: StreamRef[];
  draft?: StreamRef[];
  onEdit: (l: StreamRef[]) => void;
  onSave: (l: StreamRef[]) => Promise<void>;
}) {
  const [blankId] = useState(newStreamId);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const base = draft ?? saved;
  // Always show one empty box, so mapping a match is paste + Enter.
  const rows = base.length ? base : [{ id: blankId, url: '', delaySec: 0 }];
  const dirty = !!draft && !sameStreams(draft, saved);
  const name = `${m.home.name} vs ${m.away.name}`;

  const save = async () => {
    if (!dirty || busy) return;
    const list = rows.filter((r) => r.url.trim());
    const bad = list.find((r) => !toEmbed(r.url, { parentHost: location.hostname, muted: true }));
    if (bad) {
      setMsg({ ok: false, text: 'That isn’t a web address. It should start with https://' });
      return;
    }
    setBusy(true);
    try {
      await onSave(list);
      setMsg({ ok: true, text: list.length ? 'Saved' : 'Removed' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const edit = (list: StreamRef[]) => {
    setMsg(null);
    onEdit(list);
  };

  const day = m.state === 'pre' ? dayPrefix(Date.parse(m.kickoff), now) : '';
  return (
    <form
      className={`admin-row ${saved.length ? 'mapped' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="admin-match">
        <span className={`status ${m.state}`}>
          {m.state === 'in' && <span className="live-dot" />}
          {day} {statusText(m)}
        </span>
        <div>
          <b>{name}</b>
          <div className="small muted">{m.leagueName}</div>
        </div>
      </div>
      <div>
        {rows.map((r, i) => {
          const kind = r.url.trim() ? toEmbed(r.url, { parentHost: location.hostname, muted: true })?.kind : undefined;
          const set = (patch: Partial<StreamRef>) => edit(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div className="stream-edit" key={r.id}>
              <input aria-label={`Stream link for ${name}`} placeholder="Paste stream link" inputMode="url" autoComplete="off" value={r.url} onChange={(e) => set({ url: e.target.value })} />
              {r.url.trim() !== '' && (
                <>
                  <input aria-label="Label" placeholder={kind ? KIND_NAME[kind] : 'Label'} value={r.label ?? ''} onChange={(e) => set({ label: e.target.value })} />
                  <label className="delay">
                    <input type="number" min={0} max={600} aria-label="Delay in seconds" value={r.delaySec} onChange={(e) => set({ delaySec: Number(e.target.value) })} />
                    <span>s delay</span>
                  </label>
                  <button type="button" className="btn" onClick={() => edit(rows.filter((_, j) => j !== i))} aria-label={`Remove this stream from ${name}`} title="Remove">
                    ✕
                  </button>
                </>
              )}
            </div>
          );
        })}
        {(dirty || msg || saved.length > 0) && (
          <div className="row-actions">
            {(dirty || busy) && (
              <button className="btn primary" disabled={busy}>
                {busy ? 'Saving…' : 'Save'}
              </button>
            )}
            {rows[rows.length - 1].url.trim() !== '' && rows.length < MAX_STREAMS && (
              <button type="button" className="link" onClick={() => edit([...rows, { id: newStreamId(), url: '', delaySec: 0 }])}>
                Add a backup stream
              </button>
            )}
            <span role="status" className={`small ${msg?.ok ? 'good' : 'bad'}`}>
              {msg?.text}
            </span>
          </div>
        )}
      </div>
    </form>
  );
}

function SettingsForm({ pw }: { pw: string }) {
  const [s, setS] = useState<RzSettings | null>(null);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    fetch('/api/settings')
      .then((r) => r.json())
      .then((x) => setS(x.redzone))
      .catch(() => {});
  }, []);
  if (!s) return null;
  const field = (k: keyof RzSettings, label: string, hint: string) => (
    <label>
      {label}
      <input type="number" value={s[k]} onChange={(e) => setS({ ...s, [k]: Number(e.target.value) })} />
      <span className="small muted">{hint}</span>
    </label>
  );
  return (
    <>
      <div className="section-title">
        <h2>RedZone tuning</h2>
      </div>
      <div className="panel">
        <div className="form-grid">
          {field('minDwellSec', 'Minimum dwell (s)', 'Stay on a match at least this long unless a goal happens elsewhere')}
          {field('switchThreshold', 'Switch threshold', 'Moment score needed to steal focus (goal = 100)')}
          {field('hotThreshold', 'Quad-box threshold', '2+ matches above this → 2×2 grid')}
          {field('halfLifeSec', 'Decay half-life (s)', 'How fast moment scores fade')}
          {field('goalFreshSec', 'Goal override window (s)', 'A goal this recent cuts in immediately')}
        </div>
        <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
          <button
            className="btn primary"
            onClick={async () => {
              try {
                await api('/settings', pw, { method: 'PUT', body: JSON.stringify({ redzone: s }) });
                setMsg('Saved. RedZone pages that are already open pick this up when reloaded.');
              } catch (e) {
                setMsg((e as Error).message);
              }
            }}
          >
            Save settings
          </button>
          <span className="small muted">{msg}</span>
        </div>
      </div>
    </>
  );
}

function AliasForm({ pw }: { pw: string }) {
  const [aliases, setAliases] = useState<Record<string, string[]>>({});
  const [canonical, setCanonical] = useState('');
  const [variant, setVariant] = useState('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    api<Record<string, string[]>>('/aliases', pw).then(setAliases, (e: Error) => setMsg(e.message));
  }, [pw]);
  return (
    <>
      <div className="section-title">
        <h2>Team aliases</h2>
      </div>
      <div className="panel">
        <p className="small muted" style={{ marginTop: 0 }}>
          Teach the matcher that two spellings are the same club (accents, “FC”, punctuation are already ignored). Example: canonical <code>racing santander</code>, variant{' '}
          <code>real racing club</code>. Check <a href="/debug/unmatched">/debug/unmatched</a> for candidates.
        </p>
        <form
          style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const r = await api<{ aliases: Record<string, string[]> }>('/aliases', pw, { method: 'POST', body: JSON.stringify({ canonical, variant }) });
              setAliases(r.aliases);
              setVariant('');
              setMsg('Added. Matching re-runs immediately.');
            } catch (err) {
              setMsg((err as Error).message);
            }
          }}
        >
          <input aria-label="Canonical name" placeholder="Canonical name (e.g. ESPN’s)" value={canonical} onChange={(e) => setCanonical(e.target.value)} />
          <input aria-label="Other spelling" placeholder="Other spelling (e.g. Polymarket’s)" value={variant} onChange={(e) => setVariant(e.target.value)} />
          <button className="btn primary">Add alias</button>
          <span className="small muted">{msg}</span>
        </form>
        {Object.keys(aliases).length > 0 && (
          <ul className="small" style={{ marginBottom: 0 }}>
            {Object.entries(aliases).map(([k, v]) => (
              <li key={k}>
                <b>{k}</b> ⇐ {v.join(', ')}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
