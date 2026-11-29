'use client';

import type { AnomalyEvent } from 'shared-types';

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

export default function Anomalies({ events }: { events: AnomalyEvent[] }) {
  return (
    <div>
      <h2>Anomalies ({events.length})</h2>
      <table border={1} cellPadding={4} style={{ borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th>time</th>
            <th>kind</th>
            <th>scope</th>
            <th>source</th>
            <th>destination</th>
            <th>syn rate</th>
            <th>completion ratio</th>
            <th>unanswered ratio</th>
            <th>distinct ports</th>
            <th>ports</th>
            <th>RST count</th>
            <th>RST rate</th>
            <th>established RSTs</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event, index) => (
            <tr key={`a-${index}`}>
              <td>{new Date(event.timestamp).toLocaleTimeString()}</td>
              <td>{event.kind}</td>
              <td>{event.scope}</td>
              <td>{event.source}</td>
              <td>{event.destination}</td>
              <td>{event.synRate}</td>
              <td>{percent(event.completionRatio)}</td>
              <td>{percent(event.unansweredRatio)}</td>
              <td>{event.distinctPorts}</td>
              <td>{event.ports.join(', ')}</td>
              <td>{event.rstCount}</td>
              <td>{event.rstRate}</td>
              <td>{event.establishedRsts}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
