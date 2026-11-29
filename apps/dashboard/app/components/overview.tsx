'use client';

import type { LoadReportEvent } from 'shared-types';

import { formatLoadCard } from '../../lib/load';
import { useServices } from '../../lib/use-services';

export default function Overview({ loadEvents = [] }: { loadEvents?: LoadReportEvent[] }) {
  const services = useServices();
  const latest = loadEvents[0];
  const lines = latest === undefined ? [] : formatLoadCard(latest);

  return (
    <div>
      <h2>Overview</h2>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
          gap: '1rem',
        }}
      >
        {services.map((service) => (
          <div key={service.name} style={{ border: '1px solid #ddd', borderRadius: 6, padding: '1rem' }}>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '1rem' }}>
              <span style={{ color: service.status === 'up' ? 'green' : 'red' }}>●</span> {service.name}
            </h3>
            <p style={{ margin: '0.25rem 0', fontSize: '0.8rem', color: '#666' }}>{service.displayUrl ?? service.url}</p>
            {service.latencyMs !== undefined && (
              <p style={{ margin: '0.25rem 0', fontSize: '0.8rem' }}>{service.latencyMs.toFixed(1)} ms</p>
            )}
            <pre
              style={{
                fontSize: '0.7rem',
                overflow: 'auto',
                maxHeight: 180,
                background: '#f6f6f6',
                padding: '0.5rem',
              }}
            >
              {JSON.stringify(service.detail ?? service.error, null, 2)}
            </pre>
          </div>
        ))}
      </div>

      <h3 style={{ fontSize: '1rem', margin: '1.5rem 0 0.5rem' }}>Latest stress run</h3>
      <div style={{ border: '1px solid #ddd', borderRadius: 6, padding: '1rem', maxWidth: 520 }}>
        {latest === undefined ? (
          <p style={{ margin: 0, fontSize: '0.85rem', color: '#666' }}>
            No stress run reported yet. Run the load demo with{' '}
            <code>--collector &lt;dashboard&gt;/api</code>.
          </p>
        ) : (
          <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: '0.85rem' }}>
            <div style={{ fontWeight: 600 }}>{lines[0]}</div>
            <div style={{ marginTop: '0.35rem' }}>{lines[1]}</div>
            <div style={{ marginTop: '0.35rem', color: '#666' }}>{lines[2]}</div>
            <div style={{ marginTop: '0.5rem', fontSize: '0.75rem', color: '#666' }}>
              target: {latest.target} · clock offset {latest.clockOffsetMs.toFixed(1)}ms
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
