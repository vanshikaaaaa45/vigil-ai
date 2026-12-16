import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { io as socketClient } from 'socket.io-client';
import api, { BASE } from '../api/client';
import { useAuth } from '../store/auth';
import { useCanEdit } from '../store/team';
import { toast } from '../utils/toast';

const STATUS_STYLE = {
  awaiting_approval: { label: 'AWAITING APPROVAL', cls: 'pill-amber' },
  investigating:     { label: 'INVESTIGATING',     cls: 'pill-blue' },
  executing:         { label: 'EXECUTING',         cls: 'pill-blue' },
  completed:         { label: 'RESOLVED',          cls: 'pill-green' },
  approved:          { label: 'APPROVED',          cls: 'pill-green' },
  execution_failed:  { label: 'EXECUTION FAILED',  cls: 'pill-red' },
  budget_exhausted:  { label: 'BUDGET EXHAUSTED',  cls: 'pill-amber' },
  rejected:          { label: 'REJECTED',          cls: 'pill-red' },
  failed:            { label: 'FAILED',            cls: 'pill-red' },
};

const PILLAR_COLOR = {
  watch:    { label: 'WATCH · UPTIME',  cls: 'pill-cyan' },
  stream:   { label: 'STREAM · LOGS',   cls: 'pill-purple' },
  relay:    { label: 'RELAY · WEBHOOK', cls: 'pill-amber' },
  database: { label: 'DATABASE',        cls: 'pill-red' },
};

const TRIGGER_LABEL = {
  watch_down:   'Watch Down',
  watch_slow:   'Watch Slow',
  stream_alert: 'Stream Alert',
  relay_failed: 'Relay Failed',
  simulated:    'Simulated Cascade',
  manual:       'Manual Triage',
};

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export default function Investigate() {
  const qc = useQueryClient();
  const canEdit = useCanEdit();
  const accessToken = useAuth((s) => s.accessToken);

  const [filter, setFilter] = useState('all');
  const [selectedId, setSelectedId] = useState(null);
  const [detailTab, setDetailTab] = useState('rca');
  const [comment, setComment] = useState('');
  const [showNewModal, setShowNewModal] = useState(false);
  const [showToolsModal, setShowToolsModal] = useState(false);
  const [form, setForm] = useState({
    title: '',
    service_name: '',
    symptom: '',
    window_minutes: 60,
  });

  // Live Socket.IO subscription for background Watch/Stream/Relay investigations
  useEffect(() => {
    if (!accessToken) return;
    const socketOrigin = BASE.startsWith('http')
      ? BASE.replace(/\/api\/?$/, '')
      : window.location.origin;

    const sock = socketClient(socketOrigin, {
      withCredentials: true,
      transports: ['polling', 'websocket'],
    });
    sock.on('connect', () => sock.emit('auth', accessToken));
    sock.on('ai:investigation', (inv) => {
      qc.invalidateQueries({ queryKey: ['ai-investigations'] });
      if (inv?.id) {
        setSelectedId((prev) => prev || inv.id);
      }
      if (inv?.status === 'awaiting_approval') {
        toast.warn(`AI SRE ready for approval: ${inv.title}`);
      }
    });
    return () => sock.disconnect();
  }, [accessToken, qc]);

  const { data: statusData } = useQuery({
    queryKey: ['ai-status'],
    queryFn: () => api.get('/ai/status').then((r) => r.data),
    refetchInterval: 30_000,
  });

  const { data: listData, isLoading } = useQuery({
    queryKey: ['ai-investigations'],
    queryFn: () => api.get('/ai/investigations?limit=40').then((r) => r.data),
    refetchInterval: 10_000,
  });

  const investigations = listData?.investigations || [];

  const filtered = useMemo(() => {
    if (filter === 'all') return investigations;
    return investigations.filter((i) => i.status === filter);
  }, [investigations, filter]);

  const active = useMemo(() => {
    if (!filtered.length) return investigations.find((i) => i.id === selectedId) || null;
    return filtered.find((i) => i.id === selectedId) || filtered[0];
  }, [filtered, investigations, selectedId]);

  const simulateMut = useMutation({
    mutationFn: () => api.post('/ai/simulate-outage', { scenario: 'checkout_db_cascade' }).then((r) => r.data),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['ai-investigations'] });
      qc.invalidateQueries({ queryKey: ['global-stats'] });
      if (res?.investigation?.id) {
        setSelectedId(res.investigation.id);
        setFilter('all');
        setDetailTab('rca');
      }
      toast.success('Simulated outage across Watch + Stream + Relay — AI diagnosis ready!');
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Simulation failed'),
  });

  const investigateMut = useMutation({
    mutationFn: (payload) => api.post('/ai/investigate', payload).then((r) => r.data),
    onSuccess: (inv) => {
      qc.invalidateQueries({ queryKey: ['ai-investigations'] });
      setShowNewModal(false);
      setForm({ title: '', service_name: '', symptom: '', window_minutes: 60 });
      if (inv?.id) setSelectedId(inv.id);
      toast.success('LangGraph investigation paused for review');
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Failed to launch investigation'),
  });

  const decideMut = useMutation({
    mutationFn: ({ id, decision, note }) =>
      api.post(`/ai/investigations/${id}/approve`, { decision, comment: note }).then((r) => r.data),
    onSuccess: (updated) => {
      qc.invalidateQueries({ queryKey: ['ai-investigations'] });
      qc.invalidateQueries({ queryKey: ['global-stats'] });
      setComment('');
      if (updated?.status === 'completed') {
        setDetailTab('postmortem');
        toast.success('Remediation executed & saved to pgvector episodic memory');
      } else {
        toast.info('Proposed remediation rejected');
      }
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Approval action failed'),
  });

  const pendingCount = investigations.filter((i) => i.status === 'awaiting_approval').length;
  const resolvedCount = investigations.filter((i) => i.status === 'completed').length;
  const toolCount = statusData?.tools?.count ?? 0;
  const aiOnline = Boolean(statusData?.online);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* Top Bar */}
      <div className="topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="topbar-title">AI SRE War Room</span>
              <span className={`pill ${aiOnline ? 'pill-green' : 'pill-red'}`}>
                <span className="dot" />
                {aiOnline ? `LANGGRAPH + MCP ONLINE (${toolCount} TOOLS)` : 'AI ENGINE OFFLINE'}
              </span>
            </div>
            <div className="topbar-sub">
              Cross-pillar root-cause correlation across Watch, Stream, Relay & pgvector episodic memory
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setShowToolsModal(true)}
            title="Inspect connected MCP tools"
          >
            🔌 MCP Tools ({toolCount})
          </button>
          {canEdit && (
            <>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => setShowNewModal(true)}
              >
                + Manual Triage
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={simulateMut.isPending}
                onClick={() => simulateMut.mutate()}
              >
                {simulateMut.isPending ? 'Simulating Cascade…' : '⚡ Simulate Outage'}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Main Scrollable Content */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* KPI Strip */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 12 }}>
          <div className="stat">
            <div className="stat-label">Awaiting Human Approval</div>
            <div className="stat-value" style={{ color: pendingCount > 0 ? 'var(--amber)' : 'var(--text)' }}>
              {pendingCount}
            </div>
            <div className="stat-sub">LangGraph HITL breakpoints paused</div>
          </div>
          <div className="stat">
            <div className="stat-label">Total Investigations</div>
            <div className="stat-value">{investigations.length}</div>
            <div className="stat-sub">Watch · Stream · Relay correlated</div>
          </div>
          <div className="stat">
            <div className="stat-label">Resolved & Memorized</div>
            <div className="stat-value" style={{ color: 'var(--green)' }}>{resolvedCount}</div>
            <div className="stat-sub">Indexed in pgvector episodic memory</div>
          </div>
          <div className="stat">
            <div className="stat-label">Operational MCP Tools</div>
            <div className="stat-value" style={{ color: 'var(--cyan)' }}>{toolCount}</div>
            <div className="stat-sub">Tenant-isolated telemetry queries</div>
          </div>
        </div>

        {/* 2-Column War Room */}
        <div style={{ display: 'grid', gridTemplateColumns: '350px 1fr', gap: 16, flex: 1, minHeight: 520 }}>
          {/* Left Queue */}
          <div className="card" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div className="card-head" style={{ gap: 6, flexWrap: 'wrap' }}>
              <span className="card-title">Incident Queue</span>
              <div style={{ display: 'flex', gap: 4 }}>
                {[
                  ['all', 'All'],
                  ['awaiting_approval', 'Pending'],
                  ['completed', 'Resolved'],
                  ['rejected', 'Rejected'],
                ].map(([k, lbl]) => (
                  <button
                    key={k}
                    className={`btn btn-sm ${filter === k ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ padding: '4px 8px', fontSize: 10 }}
                    onClick={() => setFilter(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto' }}>
              {isLoading && (
                <div style={{ padding: 24, fontSize: 12, color: 'var(--muted)' }} className="mono">
                  Loading investigations…
                </div>
              )}

              {!isLoading && filtered.length === 0 && (
                <div className="empty" style={{ padding: '36px 16px' }}>
                  <div className="empty-icon">🛡️</div>
                  <div className="empty-h">No incidents in queue</div>
                  <div className="empty-p">
                    Click <strong>⚡ Simulate Outage</strong> above to watch a cascading failure across Watch, Stream, and Relay get diagnosed live.
                  </div>
                </div>
              )}

              {filtered.map((item) => {
                const isSel = active?.id === item.id;
                const st = STATUS_STYLE[item.status] || { label: item.status?.toUpperCase(), cls: 'pill-blue' };
                return (
                  <div
                    key={item.id}
                    onClick={() => setSelectedId(item.id)}
                    style={{
                      padding: '12px 14px',
                      borderBottom: '1px solid var(--border)',
                      borderLeft: isSel ? '3px solid var(--accent)' : '3px solid transparent',
                      background: isSel ? 'var(--bg4)' : 'transparent',
                      cursor: 'pointer',
                      transition: 'background .12s',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
                      <span className={`pill ${st.cls}`}>
                        <span className="dot" />
                        {st.label}
                      </span>
                      <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
                        {Math.round((item.confidence || 0) * 100)}% conf
                      </span>
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', lineHeight: 1.35, marginBottom: 5 }}>
                      {item.title}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)' }} className="mono">
                      <span>{TRIGGER_LABEL[item.trigger_type] || item.trigger_type} · {item.service_name || 'multi-service'}</span>
                      <span>{fmtTime(item.created_at)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Right Inspector */}
          <div className="card" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {!active ? (
              <div className="empty" style={{ margin: 'auto' }}>
                <div className="empty-icon">🤖</div>
                <div className="empty-h">AI SRE Investigation Inspector</div>
                <div className="empty-p">
                  Select an investigation on the left, or click <strong>⚡ Simulate Outage</strong> to trigger a multi-pillar incident.
                </div>
              </div>
            ) : (
              <div style={{ flex: 1, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
                {/* Header Summary */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                      <span className={`pill ${(STATUS_STYLE[active.status] || {}).cls || 'pill-blue'}`}>
                        <span className="dot" />
                        {(STATUS_STYLE[active.status] || {}).label || active.status}
                      </span>
                      <span className="pill pill-red">{String(active.severity || 'high').toUpperCase()}</span>
                      <span className="pill pill-purple">{TRIGGER_LABEL[active.trigger_type] || active.trigger_type}</span>
                      {active.service_name && <span className="pill pill-cyan">{active.service_name}</span>}
                    </div>
                    <h2 style={{ fontSize: 19, fontWeight: 800, letterSpacing: '-0.4px' }}>{active.title}</h2>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                      Thread: {active.thread_id} · Created: {fmtTime(active.created_at)}
                    </div>
                  </div>

                  {/* Confidence Gauge */}
                  <div style={{ minWidth: 160, background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 14px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)', marginBottom: 6 }} className="mono">
                      <span>RCA CONFIDENCE</span>
                      <strong style={{ color: 'var(--text)' }}>{Math.round((active.confidence || 0) * 100)}%</strong>
                    </div>
                    <div style={{ height: 6, borderRadius: 3, background: 'var(--bg5)', overflow: 'hidden' }}>
                      <div style={{
                        width: `${Math.round((active.confidence || 0) * 100)}%`,
                        height: '100%',
                        background: (active.confidence || 0) >= 0.75 ? 'var(--green)' : 'var(--amber)',
                      }} />
                    </div>
                  </div>
                </div>

                {/* Human-in-the-Loop Approval Gate */}
                {active.status === 'awaiting_approval' && active.proposed_action && (
                  <div style={{
                    background: 'linear-gradient(135deg, rgba(245,158,11,.10), rgba(249,115,22,.08))',
                    border: '1px solid rgba(249,115,22,.45)',
                    borderRadius: 10,
                    padding: 16,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 16 }}>⏸️</span>
                        <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--amber2)' }}>
                          HUMAN-IN-THE-LOOP APPROVAL REQUIRED
                        </span>
                      </div>
                      <span className="pill pill-amber">
                        ACTION: {active.proposed_action.action_type} · RISK: {String(active.proposed_action.risk_level || 'medium').toUpperCase()}
                      </span>
                    </div>

                    <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>
                      {active.proposed_action.target_label}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 12 }}>
                      {active.proposed_action.reason}
                    </div>

                    {canEdit ? (
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          className="input"
                          style={{ flex: 1, minWidth: 220 }}
                          placeholder="Optional engineering note (e.g., DB pool recovered; replay safe)…"
                          value={comment}
                          onChange={(e) => setComment(e.target.value)}
                        />
                        <button
                          className="btn btn-success"
                          disabled={decideMut.isPending}
                          onClick={() => decideMut.mutate({ id: active.id, decision: 'approved', note: comment })}
                        >
                          {decideMut.isPending ? 'Executing…' : '✓ Approve & Execute'}
                        </button>
                        <button
                          className="btn btn-danger"
                          disabled={decideMut.isPending}
                          onClick={() => decideMut.mutate({ id: active.id, decision: 'rejected', note: comment || 'Rejected in War Room' })}
                        >
                          ✕ Reject
                        </button>
                      </div>
                    ) : (
                      <div className="mono" style={{ fontSize: 11, color: 'var(--amber)' }}>
                        Viewer role cannot approve remediation actions.
                      </div>
                    )}
                  </div>
                )}

                {/* Execution Audit Banner if Completed/Rejected */}
                {(active.status === 'completed' || active.status === 'rejected') && active.action_result && (
                  <div className={active.status === 'completed' ? 'ok-box' : 'err-box'} style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <strong>{active.status === 'completed' ? '✓ Remediation Executed' : '✕ Remediation Rejected'}</strong>
                      <div className="mono" style={{ fontSize: 11, marginTop: 2 }}>
                        {active.human_comment ? `Note: "${active.human_comment}" · ` : ''}
                        Action: {active.proposed_action?.action_type || 'none'}
                      </div>
                    </div>
                    <span className="mono" style={{ fontSize: 11 }}>{fmtTime(active.decided_at)}</span>
                  </div>
                )}

                {/* Cross-Pillar Blast Radius */}
                <div>
                  <div className="card-title" style={{ marginBottom: 8 }}>Cross-Pillar Blast Radius</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 }}>
                    {(active.blast_radius || []).map((item, idx) => {
                      const p = PILLAR_COLOR[item.pillar] || { label: String(item.pillar || 'SERVICE').toUpperCase(), cls: 'pill-blue' };
                      return (
                        <div key={idx} style={{ background: 'var(--bg3)', border: '1px solid var(--border2)', borderRadius: 8, padding: 12 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                            <span className={`pill ${p.cls}`}>{p.label}</span>
                            <span className="mono" style={{ fontSize: 10, color: 'var(--red2)' }}>
                              {String(item.impact_level || 'high').toUpperCase()}
                            </span>
                          </div>
                          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>{item.component}</div>
                          <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.45 }}>{item.detail}</div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Inspector Tabs */}
                <div>
                  <div style={{ display: 'flex', gap: 6, borderBottom: '1px solid var(--border)', paddingBottom: 10, marginBottom: 12, flexWrap: 'wrap' }}>
                    {[
                      ['rca', 'Root Cause & Timeline'],
                      ['mcp', `MCP Tool Calls (${(active.mcp_tool_calls || []).length})`],
                      ['memory', `Episodic Memory (${(active.similar_incidents || []).length})`],
                      ['postmortem', 'Postmortem Report'],
                    ].map(([tabKey, tabLabel]) => (
                      <button
                        key={tabKey}
                        className={`btn btn-sm ${detailTab === tabKey ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setDetailTab(tabKey)}
                      >
                        {tabLabel}
                      </button>
                    ))}
                  </div>

                  {detailTab === 'rca' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, padding: 14 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 8, flexWrap: 'wrap' }}>
                          <div className="label" style={{ marginBottom: 0 }}>Verified Root Cause Analysis</div>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            <span className="pill pill-cyan">{String(active.mode || 'pipeline').toUpperCase()} MODE</span>
                            {active.diagnosis_mode && (
                              <span className={`pill ${active.diagnosis_mode === 'heuristic_fallback' ? 'pill-amber' : 'pill-purple'}`}>
                                {active.diagnosis_mode}
                              </span>
                            )}
                            {active.incomplete && <span className="pill pill-red">INCOMPLETE</span>}
                          </div>
                        </div>
                        <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text)' }}>
                          {active.root_cause || 'Diagnosis pending…'}
                        </div>
                        {active.fallback_reason && (
                          <div className="mono" style={{ fontSize: 11, color: 'var(--amber)', marginTop: 8 }}>
                            Fallback reason: {active.fallback_reason}
                          </div>
                        )}
                      </div>
                      <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, padding: 14 }}>
                        <div className="label">LangGraph Execution Timeline</div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                          {(active.timeline || []).map((t, i) => (
                            <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'baseline', fontSize: 12 }}>
                              <span className="pill pill-blue" style={{ minWidth: 112, justifyContent: 'center' }}>{t.step}</span>
                              <span style={{ color: 'var(--text)', flex: 1 }}>{t.detail}</span>
                              <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>{fmtTime(t.at)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {detailTab === 'mcp' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      {(active.agent_trace || []).length > 0 && (
                        <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
                          <div className="thead" style={{ gridTemplateColumns: '60px 170px 1fr 110px 70px' }}>
                            <span>Step</span>
                            <span>Agent Tool</span>
                            <span>Result Summary</span>
                            <span>Status</span>
                            <span style={{ textAlign: 'right' }}>Tokens</span>
                          </div>
                          {active.agent_trace.map((st, idx) => (
                            <div key={idx} className="trow" style={{ gridTemplateColumns: '60px 170px 1fr 110px 70px' }}>
                              <span className="mono" style={{ fontSize: 11 }}>#{st.step}</span>
                              <span className="mono" style={{ fontSize: 12, color: 'var(--purple)', fontWeight: 600 }}>{st.tool}</span>
                              <span className="mono" style={{ fontSize: 11, color: 'var(--text2)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {st.result_summary}
                              </span>
                              <span className="mono" style={{ fontSize: 11, color: st.execution_status === 'rejected' ? 'var(--red)' : 'var(--green)' }}>
                                {st.execution_status || 'ok'}
                              </span>
                              <span className="mono" style={{ fontSize: 11, textAlign: 'right' }}>{st.tokens || 0}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
                        <div className="thead" style={{ gridTemplateColumns: '190px 1fr 90px' }}>
                          <span>MCP Tool</span>
                          <span>Arguments (Tenant Scoped)</span>
                          <span style={{ textAlign: 'right' }}>Latency</span>
                        </div>
                        {(active.mcp_tool_calls || []).map((c, idx) => (
                          <div key={idx} className="trow" style={{ gridTemplateColumns: '190px 1fr 90px' }}>
                            <span className="mono" style={{ fontSize: 12, color: 'var(--cyan)', fontWeight: 600 }}>{c.tool}</span>
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text2)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {JSON.stringify(c.arguments || {})}
                            </span>
                            <span className="mono" style={{ fontSize: 11, textAlign: 'right', color: 'var(--green)' }}>
                              {c.latency_ms} ms
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {detailTab === 'memory' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {(active.similar_incidents || []).length === 0 ? (
                        <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, padding: 16, fontSize: 12, color: 'var(--muted)' }} className="mono">
                          No similar historical incidents matched yet. Approving this investigation stores its root cause & fix in pgvector for future matching.
                        </div>
                      ) : (
                        active.similar_incidents.map((m, idx) => (
                          <div key={idx} style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, padding: 14 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                              <span className="pill pill-purple">{m.service_name || 'service'}</span>
                              <span className="mono" style={{ fontSize: 11, color: 'var(--green)' }}>
                                similarity: {m.similarity}
                              </span>
                            </div>
                            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{m.summary_text}</div>
                            <div style={{ fontSize: 12, color: 'var(--text2)' }}>
                              <strong>Resolution:</strong> {m.resolution_text}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {detailTab === 'postmortem' && (
                    <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 8, padding: 14 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                        <span className="label" style={{ marginBottom: 0 }}>Auto-Generated Markdown Postmortem</span>
                        {active.postmortem_md && (
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              navigator.clipboard?.writeText(active.postmortem_md);
                              toast.success('Postmortem copied to clipboard');
                            }}
                          >
                            Copy Markdown
                          </button>
                        )}
                      </div>
                      <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.6, color: 'var(--text2)' }}>
                        {active.postmortem_md || 'Approve or reject the proposed remediation action above to finalize the postmortem report.'}
                      </pre>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Manual Investigation Modal */}
      {showNewModal && (
        <div className="overlay" onClick={() => setShowNewModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">Start Manual AI Investigation</div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                investigateMut.mutate(form);
              }}
            >
              <div className="field">
                <label className="label">Incident Title *</label>
                <input
                  className="input"
                  required
                  placeholder="e.g., Checkout API 503 latency spike"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                />
              </div>
              <div className="row2">
                <div className="field">
                  <label className="label">Service Name</label>
                  <input
                    className="input"
                    placeholder="e.g., payments-api"
                    value={form.service_name}
                    onChange={(e) => setForm({ ...form, service_name: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label className="label">Lookback (min)</label>
                  <input
                    className="input"
                    type="number"
                    min={5}
                    max={1440}
                    value={form.window_minutes}
                    onChange={(e) => setForm({ ...form, window_minutes: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div className="field">
                <label className="label">Observed Symptom</label>
                <textarea
                  className="input"
                  rows={3}
                  placeholder="Describe failing monitors, log bursts, or webhook errors…"
                  value={form.symptom}
                  onChange={(e) => setForm({ ...form, symptom: e.target.value })}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn btn-ghost" onClick={() => setShowNewModal(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={investigateMut.isPending}>
                  {investigateMut.isPending ? 'Investigating…' : 'Run LangGraph Agent'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MCP Tool Inspector Modal */}
      {showToolsModal && (
        <div className="overlay" onClick={() => setShowToolsModal(false)}>
          <div className="modal" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <div className="modal-title" style={{ marginBottom: 0 }}>Connected Operational MCP Tools</div>
              <button className="btn btn-ghost btn-sm" onClick={() => setShowToolsModal(false)}>Close</button>
            </div>
            <div style={{ maxHeight: 380, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {(statusData?.tools?.tools || []).map((t) => (
                <div key={t.name} style={{ background: 'var(--bg3)', border: '1px solid var(--border2)', borderRadius: 8, padding: 12 }}>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--cyan)', marginBottom: 4 }}>{t.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--text2)' }}>{t.description}</div>
                </div>
              ))}
              {toolCount === 0 && (
                <div className="mono" style={{ fontSize: 12, color: 'var(--muted)' }}>
                  AI service offline — start uvicorn on port 8001 to inspect live MCP schemas.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

