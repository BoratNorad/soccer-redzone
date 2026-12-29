import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ConnectionBanner, Ticker, TopBar } from './components/common';
import { scoresDelayed } from './lib/board';
import { FeedContext, useFeed, useNow } from './lib/feed';
import { Admin } from './pages/Admin';
import { Gamecast } from './pages/Gamecast';
import { Home } from './pages/Home';
import { RedZone } from './pages/RedZone';
import './styles.css';

function App() {
  const loc = useLocation();
  const match = loc.pathname.match(/^\/match\/([^/]+)/)?.[1] ?? null;
  const feed = useFeed({ match });
  const now = useNow(15_000);
  const stale = feed.phase !== 'live' || scoresDelayed(feed.board);
  // The board and gamecast draw their own full-page state until a first board arrives.
  const ownsFirstLoad = !feed.board && !/^\/(redzone|admin)/.test(loc.pathname);
  return (
    <FeedContext.Provider value={feed}>
      <div className={`app ${stale ? 'is-stale' : ''}`}>
        <Ticker board={feed.board} stale={stale} now={now + feed.clockOffset} />
        <TopBar board={feed.board} phase={feed.phase} />
        {!ownsFirstLoad && <ConnectionBanner feed={feed} />}
        <main>
          <Routes>
            <Route path="/match/:id" element={<Gamecast key={match} />} />
            <Route path="/redzone" element={<RedZone />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="*" element={<Home />} />
          </Routes>
        </main>
      </div>
    </FeedContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
