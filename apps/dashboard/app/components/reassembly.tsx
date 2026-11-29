'use client';

import type { ReassemblyEvent } from 'shared-types';

export default function Reassembly({ events }: { events: ReassemblyEvent[] }) {
  return (
    <div>
      <h2>Reassembly ({events.length})</h2>
      <table border={1} cellPadding={4} style={{ borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th>time</th>
            <th>kind</th>
            <th>connection</th>
            <th>from</th>
            <th>seq</th>
            <th>end</th>
            <th>bytes</th>
            <th>traceId</th>
            <th>path</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event, index) => (
            <tr key={`r-${index}`}>
              <td>{new Date(event.timestamp).toLocaleTimeString()}</td>
              <td>{event.kind}</td>
              <td>{event.connectionId}</td>
              <td>{event.from}</td>
              <td>{event.seq}</td>
              <td>{event.end}</td>
              <td>{event.bytes}</td>
              <td>{event.traceId ?? '-'}</td>
              <td>{event.path ?? '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
