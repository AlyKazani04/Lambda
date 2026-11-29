'use client';

import { useEffect, useState, type CSSProperties } from 'react';

import { ANOMALY_CHANNEL, LOAD_CHANNEL, REASSEMBLY_CHANNEL, SNI_ROUTE_CHANNEL, type AnomalyEvent, type FrameEvent, type LoadReportEvent, type ReassemblyEvent, type RetransmitEvent, type SlowlorisEvent, type RttEstimateEvent, type SniRouteEvent, type TcpMetadataEvent, type TcpStateEvent } from 'shared-types';

import { parseAnomalyEvent, parseFrameEvent, parseLoadEvent, parseReassemblyEvent, parseRetransmitEvent, parseRttEvent, parseSlowlorisEvent, parseSniRouteEvent, parseTcpEvent, parseTcpStateEvent } from '../lib/stream';
import { useServices } from '../lib/use-services';

import Frames from './components/frames';
import Anomalies from './components/anomalies';
import Connections from './components/connections';
import Rtt from './components/rtt';
import Retransmits from './components/retransmits';
import Reassembly from './components/reassembly';
import Slowloris from './components/slowloris';
import SniRoutes from './components/sni-routes';
import Overview from './components/overview';
import ServiceDetail from './components/service-detail';
import TcpTable from './components/tcp';

interface StreamMessage {
  channel: string;
  payload: unknown;
}

const MAX_ROWS = 200;

type BuiltinView = 'overview' | 'frames' | 'tcp' | 'connections' | 'rtt' | 'retransmits' | 'slowloris' | 'sni-routes' | 'anomalies' | 'reassembly';

function sidebarButtonStyle(active: boolean): CSSProperties {
  return {
    display: 'block',
    width: '100%',
    textAlign: 'left',
    padding: '0.4rem 0.6rem',
    marginBottom: '0.25rem',
    border: '1px solid transparent',
    borderRadius: 4,
    background: active ? '#1f6feb' : 'transparent',
    color: active ? '#fff' : '#333',
    cursor: 'pointer',
  };
}

export default function Home() {
  const [view, setView] = useState<string>('overview');
  const services = useServices();
  const serviceNames = services.map((service) => service.name);
  const [frames, setFrames] = useState<FrameEvent[]>([]);
  const [tcpEvents, setTcpEvents] = useState<TcpMetadataEvent[]>([]);
  const [stateEvents, setStateEvents] = useState<TcpStateEvent[]>([]);
  const [rttEvents, setRttEvents] = useState<RttEstimateEvent[]>([]);
  const [retransmitEvents, setRetransmitEvents] = useState<RetransmitEvent[]>([]);
  const [slowlorisEvents, setSlowlorisEvents] = useState<SlowlorisEvent[]>([]);
  const [sniRoutes, setSniRoutes] = useState<SniRouteEvent[]>([]);
  const [anomalies, setAnomalies] = useState<AnomalyEvent[]>([]);
  const [reassembly, setReassembly] = useState<ReassemblyEvent[]>([]);
  const [loadEvents, setLoadEvents] = useState<LoadReportEvent[]>([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${protocol}://${window.location.host}/ws`);

    ws.onopen = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onmessage = (event: MessageEvent<string>) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data) as unknown;
      } catch {
        return;
      }
      // A skewed proxy can send `null`, an array or a message without a
      // channel. Reject those before touching properties, and let the payload
      // validators below reject malformed frame/TCP rows individually.
      if (typeof parsed !== 'object' || parsed === null) return;
      const message = parsed as StreamMessage;
      if (typeof message.channel !== 'string') return;
      if (message.channel === 'frames') {
        const frame = parseFrameEvent(message.payload);
        if (frame === null) return;
        setFrames((prev) => [frame, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === 'tcp') {
        const event = parseTcpEvent(message.payload);
        if (event === null) return;
        setTcpEvents((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === 'tcp-state') {
        const event = parseTcpStateEvent(message.payload);
        if (event === null) return;
        setStateEvents((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === 'rtt') {
        const event = parseRttEvent(message.payload);
        if (event === null) return;
        setRttEvents((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === 'retransmit') {
        const event = parseRetransmitEvent(message.payload);
        if (event === null) return;
        setRetransmitEvents((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === 'slowloris') {
        const event = parseSlowlorisEvent(message.payload);
        if (event === null) return;
        setSlowlorisEvents((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === SNI_ROUTE_CHANNEL) {
        const event = parseSniRouteEvent(message.payload);
        if (event === null) return;
        setSniRoutes((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === ANOMALY_CHANNEL) {
        const event = parseAnomalyEvent(message.payload);
        if (event === null) return;
        setAnomalies((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === REASSEMBLY_CHANNEL) {
        const event = parseReassemblyEvent(message.payload);
        if (event === null) return;
        setReassembly((prev) => [event, ...prev].slice(0, MAX_ROWS));
      } else if (message.channel === LOAD_CHANNEL) {
        const event = parseLoadEvent(message.payload);
        if (event === null) return;
        setLoadEvents((prev) => [event, ...prev].slice(0, 20));
      }
    };

    return () => ws.close();
  }, []);

  const builtins: Array<{ id: BuiltinView; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'frames', label: 'Frames' },
    { id: 'tcp', label: 'TCP' },
    { id: 'connections', label: 'Connections' },
    { id: 'rtt', label: 'RTT' },
    { id: 'retransmits', label: 'Retransmits' },
    { id: 'slowloris', label: 'Slowloris' },
    { id: 'sni-routes', label: 'SNI Routes' },
    { id: 'anomalies', label: 'Anomalies' },
    { id: 'reassembly', label: 'Reassembly' },
  ];

  const activeService =
    view === 'overview' ||
    view === 'frames' ||
    view === 'tcp' ||
    view === 'connections' ||
    view === 'rtt' ||
    view === 'retransmits' ||
    view === 'slowloris' ||
    view === 'sni-routes' ||
    view === 'anomalies' ||
    view === 'reassembly'
      ? null
      : view;

  return (
    <div style={{ display: 'flex', fontFamily: 'system-ui, sans-serif' }}>
      <aside
        style={{
          width: 220,
          flexShrink: 0,
          borderRight: '1px solid #ddd',
          padding: '1rem',
          minHeight: '100vh',
          boxSizing: 'border-box',
        }}
      >
        <h1 style={{ fontSize: '1.2rem', margin: '0 0 1rem' }}>Lambda</h1>
        <nav>
          {builtins.map((entry) => (
            <button
              key={entry.id}
              onClick={() => setView(entry.id)}
              style={sidebarButtonStyle(view === entry.id)}
            >
              {entry.label}
            </button>
          ))}
          <a
            href="/export"
            style={{ ...sidebarButtonStyle(false), display: 'block', textDecoration: 'none' }}
          >
            Export .pcap
          </a>
        </nav>
        <h2
          style={{
            fontSize: '0.8rem',
            textTransform: 'uppercase',
            color: '#666',
            margin: '1.5rem 0 0.5rem',
          }}
        >
          Services
        </h2>
        <nav>
          {serviceNames.map((name) => (
            <button key={name} onClick={() => setView(name)} style={sidebarButtonStyle(view === name)}>
              {name}
            </button>
          ))}
        </nav>
        <p style={{ fontSize: '0.75rem', color: '#666', marginTop: '1rem' }}>
          WebSocket: {connected ? 'connected' : 'disconnected'}
        </p>
      </aside>

      <main style={{ flex: 1, padding: '1.5rem', overflow: 'auto' }}>
        {view === 'overview' && <Overview loadEvents={loadEvents} />}
        {view === 'frames' && <Frames frames={frames} />}
        {view === 'tcp' && <TcpTable events={tcpEvents} />}
        {view === 'connections' && <Connections events={stateEvents} />}
        {view === 'rtt' && <Rtt events={rttEvents} />}
        {view === 'retransmits' && <Retransmits events={retransmitEvents} />}
        {view === 'slowloris' && <Slowloris events={slowlorisEvents} />}
        {view === 'sni-routes' && <SniRoutes events={sniRoutes} />}
        {view === 'anomalies' && <Anomalies events={anomalies} />}
        {view === 'reassembly' && <Reassembly events={reassembly} />}
        {activeService !== null && <ServiceDetail name={activeService} />}
      </main>
    </div>
  );
}
