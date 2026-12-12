import { useCallback, useEffect, useState } from 'react';
import { toEmbed } from '../../../shared/embed';
import type { BoardMatch, BoardPayload, StreamRef } from '../../../shared/types';
import type { RzSettings } from '../lib/feed';
import { statusText } from '../lib/format';

const KEY = 'srz-admin-pw';

async function api<T>(path: string, pw: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/admin${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-admin-password': pw, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export function Admin() {
  const [pw, setPw] = useState(() => sessionStorage.getItem(KEY) ?? '');
  const [authed, setAuthed] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const login = useCallback(
    async (candidate: string) => {
      try {
        await api('/check', candidate);
        sessionStorage.setItem(KEY, candidate);
        setPw(candidate);
        setAuthed(true);
        setErr(null);
      } catch (e) {
        setErr((e as Error).message);
        setAuthed(false);
      }
    },
    [setPw],
  );

  useEffect(() => {
    if (pw) void login(pw);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!authed) {
    return (
      <div className="page" style={{ maxWidth: 420 }}>
        <h2>Admin</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void login(pw);
          }}
          style={{ display: 'flex', gap: 8 }}
        >
          <input type="password" placeholder="ADMIN_PASSWORD" value={pw} onChange={(e) => setPw(e.target.value)} style={{ flex: 1 }} autoFocus />
          <button className="btn primary">Sign in</button>
        </form>
        {err && <div className="notice err">{err}</div>}
      </div>
    );
  }
  return <AdminPanel pw={pw} onLogout={() => { sessionStorage.removeItem(KEY); setAuthed(false); setPw(''); }} />;
}

function AdminPanel({ pw, onLogout }: { pw: string; onLogout: () => void }) {
  const [sim, setSim] = useState(false);
  const [board, setBoard] = useState<BoardPayload | null>(null);
  const [streams, setStreams] = useState<Record<string, StreamRef[]>>({});
  const [filter, setFilter] = useState('');

  const load = useCallback(async () => {
    const [b, s] = await Promise.all([fetch(`/api/board${sim ? '?sim=1' : ''}`).then((r) => r.json()), api<Record<string, StreamRef[]>>('/streams', pw)]);
    setBoard(b);
    setStreams(s);
  }, [pw, sim]);
  useEffect(() => {
    void load();
  }, [load]);

  const matches = (board?.matches ?? []).filter((m) => !filter || `${m.home.name} ${m.away.name} ${m.leagueName}`.toLowerCase().includes(filter.toLowerCase()));
  const mappedElsewhere = Object.keys(streams).filter((id) => !(board?.matches ?? []).some((m) => m.id === id));

  return (
    <div className="page">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Admin</h2>
        <span className="muted small">Stream mappings, RedZone tuning and team aliases are saved to the server’s data directory.</span>
        <span style={{ flex: 1 }} />
        <a className="btn" href="/debug/unmatched" target="_blank" rel="noreferrer">
          Unmatched fixtures ↗
        </a>
        <button className="btn" onClick={onLogout}>
          Sign out
        </button>
      </div>

      <div className="section-title">Streams</div>
      <div className="notice small">
        Paste YouTube (watch / youtu.be / live / channel-live), Twitch (channel or video) or any embeddable iframe URL you’re allowed to use.
        <b> Delay</b> = how many seconds the stream runs behind the live data feed: RedZone waits that long before cutting to a moment.
        Calibrate it by noting when a goal pops on the board vs when you see it on the stream.
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', margin: '8px 0' }}>
        <input placeholder="Filter matches…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="small muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={sim} onChange={(e) => setSim(e.target.checked)} /> show simulation matches
        </label>
      </div>
      {matches.length === 0 && <div className="empty">No matches on today’s board.</div>}
      {matches.map((m) => (
        <StreamRow key={m.id} m={m} pw={pw} initial={streams[m.id] ?? []} onSaved={(list) => setStreams((s) => ({ ...s, [m.id]: list }))} />
      ))}
      {mappedElsewhere.length > 0 && <div className="small muted">{mappedElsewhere.length} saved mapping(s) belong to matches no longer on today’s board.</div>}

      <SettingsForm pw={pw} />
      <AliasForm pw={pw} />
    </div>
  );
}

function StreamRow({ m, pw, initial, onSaved }: { m: BoardMatch; pw: string; initial: StreamRef[]; onSaved: (l: StreamRef[]) => void }) {
  const [rows, setRows] = useState<StreamRef[]>(initial);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const dirty = JSON.stringify(rows) !== JSON.stringify(initial);
  useEffect(() => setRows(initial), [initial]);

  const save = async () => {
    try {
      const res = await api<{ streams: StreamRef[] }>(`/streams/${encodeURIComponent(m.id)}`, pw, {
        method: 'PUT',
        body: JSON.stringify({ streams: rows.filter((r) => r.url.trim()) }),
      });
      onSaved(res.streams);
      setMsg({ ok: true, text: 'Saved' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  return (
    <div className="admin-row">
      <div>
        <b>
          {m.home.name} vs {m.away.name}
        </b>
        <div className="small muted">
          {m.leagueName} · {statusText(m)} · id <code>{m.id}</code>
        </div>
      </div>
      <div>
        {rows.map((r, i) => {
          const kind = r.url ? toEmbed(r.url, { parentHost: location.hostname, muted: true })?.kind : undefined;
          const set = (patch: Partial<StreamRef>) => setRows((list) => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div className="stream-edit" key={r.id}>
              <input placeholder="https://www.youtube.com/watch?v=…" value={r.url} onChange={(e) => set({ url: e.target.value })} />
              <input placeholder={kind ? `Label (${kind})` : 'Label'} value={r.label ?? ''} onChange={(e) => set({ label: e.target.value })} />
              <input type="number" min={0} max={600} title="Delay (seconds)" value={r.delaySec} onChange={(e) => set({ delaySec: Number(e.target.value) })} />
              <button className="btn" onClick={() => setRows((list) => list.filter((_, j) => j !== i))} title="Remove">
                ✕
              </button>
            </div>
          );
        })}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="btn" onClick={() => setRows((l) => [...l, { id: Math.random().toString(36).slice(2, 10), url: '', delaySec: 0 }])}>
            + Add stream
          </button>
          <button className="btn primary" disabled={!dirty} onClick={save}>
            Save
          </button>
          {msg && <span className="small" style={{ color: msg.ok ? 'var(--good)' : '#ffb3b8' }}>{msg.text}</span>}
          {rows.length > 0 && <span className="small muted">Delay in seconds →</span>}
        </div>
      </div>
    </div>
  );
}

function SettingsForm({ pw }: { pw: string }) {
  const [s, setS] = useState<RzSettings | null>(null);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    void fetch('/api/settings').then((r) => r.json()).then((x) => setS(x.redzone));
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
      <div className="section-title">RedZone tuning</div>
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
                setMsg('Saved — open RedZone pages pick this up on reconnect/reload.');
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
    void api<Record<string, string[]>>('/aliases', pw).then(setAliases);
  }, [pw]);
  return (
    <>
      <div className="section-title">Team aliases</div>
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
              setMsg('Added — matching re-runs immediately.');
            } catch (err) {
              setMsg((err as Error).message);
            }
          }}
        >
          <input placeholder="Canonical name (e.g. ESPN’s)" value={canonical} onChange={(e) => setCanonical(e.target.value)} />
          <input placeholder="Other spelling (e.g. Polymarket’s)" value={variant} onChange={(e) => setVariant(e.target.value)} />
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
