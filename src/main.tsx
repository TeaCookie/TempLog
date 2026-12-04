import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';

function App() {
  const [status, setStatus] = React.useState('Checking local services…');

  React.useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then(async (response) => {
        const result: { status: string; database: string } = await response.json();
        if (active) setStatus(response.ok ? `API and ${result.database} database connected` : 'Service unavailable');
      })
      .catch(() => {
        if (active) setStatus('Service unavailable');
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main>
      <h1>TempLog</h1>
      <p>Cooler temperature logging</p>
      <output aria-live="polite">{status}</output>
      <PushProof />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
