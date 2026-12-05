import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';
import { AdminReadings } from './readings/AdminReadings';
import { ReadingForm } from './readings/ReadingForm';

function App() {
  const [status, setStatus] = React.useState('Checking local services…');
  const [currentTime, setCurrentTime] = React.useState<string>();

  React.useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then(async (response) => {
        const result: { status: string; database: string; currentTime?: string } = await response.json();
        if (active) {
          setStatus(response.ok ? `API and ${result.database} database connected` : 'Service unavailable');
          setCurrentTime(result.currentTime);
        }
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
      <section className="empty-state" aria-label="Temperature log">
        <h2>No readings yet</h2>
        <p>Your temperature log is ready for its first session.</p>
        {currentTime && <time data-testid="api-time" dateTime={currentTime}>API time: {new Date(currentTime).toLocaleString()}</time>}
      </section>
      <ReadingForm />
      <AdminReadings />
      <PushProof />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
