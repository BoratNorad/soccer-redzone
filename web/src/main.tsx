import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { Ticker, TopBar } from './components/common';
import { FeedContext, useFeed } from './lib/feed';
import { Admin } from './pages/Admin';
import { Gamecast } from './pages/Gamecast';
import { Home } from './pages/Home';
import { RedZone } from './pages/RedZone';
import './styles.css';

function App() {
  const loc = useLocation();
  const match = loc.pathname.match(/^\/match\/([^/]+)/)?.[1] ?? null;
  const feed = useFeed({ match });
  return (
    <FeedContext.Provider value={feed}>
      <Ticker board={feed.board} />
      <TopBar board={feed.board} connected={feed.connected} />
      <Routes>
        <Route path="/" element={<Home board={feed.board} />} />
        <Route path="/match/:id" element={<Gamecast />} />
        <Route path="/redzone" element={<RedZone />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="*" element={<Home board={feed.board} />} />
      </Routes>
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
