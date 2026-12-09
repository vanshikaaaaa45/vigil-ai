import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api, { BASE } from '../api/client';
import { toast } from '../utils/toast';

export default function Keys() {
  const qc = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [keyName, setKeyName]       = useState('');
  const [revealed, setRevealed]     = useState(null);
  const [copied, setCopied]         = useState(false);

  // 60-Second Connect Your App wizard state
  const [sdkTab, setSdkTab]           = useState('python');
  const [serviceName, setServiceName] = useState('billing-api');
  const [snippetCopied, setSnippetCopied] = useState(false);
  const [verifiedLog, setVerifiedLog] = useState(null);

  const { data: keys = [] } = useQuery({
    queryKey: ['api-keys'],
    queryFn: () => api.get('/keys').then((r) => r.data.keys),
  });

  const create = useMutation({
    mutationFn: () => api.post('/keys', { name: keyName || 'Default Key' }),
    onSuccess: (r) => {
      setRevealed(r.data.rawKey);
      setShowCreate(false);
      setKeyName('');
      qc.invalidateQueries({ queryKey: ['api-keys'] });
      toast.success('API key generated');
    },
  });

  const del = useMutation({
    mutationFn: (id) => api.delete(`/keys/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['api-keys'] });
      toast.info('API key deleted');
    },
  });

  const testIngestion = useMutation({
    mutationFn: async () => {
      const svc = (serviceName || 'my-service').trim();
      const { data } = await api.post('/logs/ingest', {
        service: svc,
        level: 'info',
        message: `Connected '${svc}' telemetry stream to VIGIL-AI successfully`,
        meta: { sdk: sdkTab, verified_from_ui: true },
      });
      return data.log;
    },
    onSuccess: (log) => {
      setVerifiedLog(log);
      toast.success(`Live event ingested for '${log.service}'!`);
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Ingestion verification failed'),
  });

  const copy = (text, flagSetter) => {
    navigator.clipboard.writeText(text);
    flagSetter(true);
    setTimeout(() => flagSetter(false), 2000);
  };

  const apiBaseOrigin = BASE.startsWith('http')
    ? BASE
    : `${window.location.origin}/api`;

  const displayKey = revealed || keys[0]?.key_prefix || 'vgl_live_your_api_key_here';
  const cleanSvc = (serviceName || 'my-service').trim();

  const snippets = useMemo(
    () => ({
      python: `# 1. Copy vigil-sdk-py/vigil_client.py into your project
from fastapi import FastAPI
from vigil_client import VigilClient

app = FastAPI()
vigil = VigilClient(
    api_key="${displayKey}",
    service="${cleanSvc}",
    base_url="${apiBaseOrigin}",
)
vigil.attach_fastapi_middleware(app)  # Auto-captures 500s & exceptions!

# Optional manual logs & Relay webhooks:
vigil.error("PostgreSQL pool timeout", {"active": 50})
vigil.event("billing-webhooks", "invoice.paid", {"invoice_id": "inv_101"})`,

      node: `// 1. npm install vigil-sdk
import Vigil from 'vigil-sdk';

const vigil = new Vigil('${displayKey}', {
  service: '${cleanSvc}',
  baseUrl: '${apiBaseOrigin}',
});

// Send errors & logs to Stream:
await vigil.error('Payment failed', { orderId: 'ord_42', code: 'DB_TIMEOUT' });

// Route outgoing webhook events via Relay:
await vigil.event('billing-webhooks', 'invoice.created', { amount: 49900 });`,

      curl: `# Send a log line to Stream:
curl -X POST ${apiBaseOrigin}/logs/ingest \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: ${displayKey}" \\
  -d '{"service":"${cleanSvc}","level":"error","message":"Upstream 503 timeout"}'

# Trigger a Relay webhook fan-out:
curl -X POST ${apiBaseOrigin}/relay/in/billing-webhooks \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: ${displayKey}" \\
  -d '{"eventType":"invoice.paid","payload":{"invoice_id":"inv_101"}}'`,
    }),
    [apiBaseOrigin, cleanSvc, displayKey]
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="topbar">
        <div>
          <div className="topbar-title">API Keys & App Integration</div>
          <div className="topbar-sub">Connect any Node.js, Python/FastAPI, or cURL service in 60 seconds</div>
        </div>
        <button className="btn btn-primary btn-sm" onClick={() => setShowCreate(true)}>+ Create key</button>
      </div>

      <div className="page-scroll">
        {/* New key reveal */}
        {revealed && (
          <div style={{ background: 'rgba(34,211,165,.06)', border: '1px solid rgba(34,211,165,.2)', borderRadius: 10, padding: '16px 18px', marginBottom: 16 }} className="anim-up">
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--green)', marginBottom: 10 }}>✓ API key created — copied straight into the SDK snippets below! Store safely now:</div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <code style={{ flex: 1, fontFamily: 'DM Mono', fontSize: 12, background: 'var(--bg3)', padding: '9px 13px', borderRadius: 6, border: '1px solid var(--border2)', color: 'var(--teal)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{revealed}</code>
              <button className="btn btn-ghost btn-sm" onClick={() => copy(revealed, setCopied)}>{copied ? '✓ Copied' : '📋 Copy'}</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setRevealed(null)}>Dismiss</button>
            </div>
          </div>
        )}

        {/* Keys table */}
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-head">
            <span className="card-title">Active keys</span>
            <span className="card-meta">{keys.length} total</span>
          </div>
          {keys.length === 0 ? (
            <div className="empty">
              <div className="empty-icon">⚿</div>
              <div className="empty-h">No API keys yet</div>
              <div className="empty-p">Create a key to authenticate your Node, Python, or webhook clients with VIGIL-AI.</div>
              <button className="btn btn-primary" onClick={() => setShowCreate(true)}>+ Create first key</button>
            </div>
          ) : (
            <>
              <div className="thead" style={{ gridTemplateColumns: '2fr 1fr 1fr 130px 90px' }}>
                <span>Key</span><span>Created</span><span>Last used</span><span>Permissions</span><span></span>
              </div>
              {keys.map((k) => (
                <div key={k.id} className="trow" style={{ gridTemplateColumns: '2fr 1fr 1fr 130px 90px' }}>
                  <div>
                    <div className="tname">{k.name}</div>
                    <div className="tsub" style={{ fontFamily: 'DM Mono' }}>{k.key_prefix}</div>
                  </div>
                  <div style={{ fontFamily: 'DM Mono', fontSize: 12, color: 'var(--muted)' }}>{new Date(k.created_at).toLocaleDateString()}</div>
                  <div style={{ fontFamily: 'DM Mono', fontSize: 12, color: 'var(--muted)' }}>{k.last_used ? new Date(k.last_used).toLocaleDateString() : 'Never'}</div>
                  <span className={`pill ${k.permissions === 'full' ? 'pill-purple' : 'pill-amber'}`}>
                    {k.permissions === 'full' ? 'Full access' : 'Read only'}
                  </span>
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => {
                      if (confirm('Delete this key? Any SDK using it stops working immediately.')) del.mutate(k.id);
                    }}
                  >
                    Delete
                  </button>
                </div>
              ))}
            </>
          )}
        </div>

        {/* 60-Second Connect Your App Wizard */}
        <div className="card">
          <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <span className="card-title">Connect Your App in 60 Seconds</span>
              <span className="card-meta" style={{ marginLeft: 10 }}>Auto-ships backend errors to Stream & triggers AI War Room</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {[
                ['python', 'Python / FastAPI'],
                ['node', 'Node.js / Express'],
                ['curl', 'cURL / HTTP'],
              ].map(([id, lbl]) => (
                <button
                  key={id}
                  className={`btn btn-sm ${sdkTab === id ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setSdkTab(id)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <label className="label">Your Service Name</label>
                <input
                  className="input"
                  value={serviceName}
                  onChange={(e) => setServiceName(e.target.value)}
                  placeholder="billing-api"
                />
              </div>
              <div style={{ display: 'flex', gap: 8, alignSelf: 'flex-end' }}>
                <button
                  className="btn btn-ghost"
                  onClick={() => copy(snippets[sdkTab], setSnippetCopied)}
                >
                  {snippetCopied ? '✓ Snippet Copied' : '📋 Copy Code'}
                </button>
                <button
                  className="btn btn-primary"
                  disabled={testIngestion.isPending}
                  onClick={() => testIngestion.mutate()}
                >
                  {testIngestion.isPending ? 'Sending…' : '⚡ Send Test Telemetry'}
                </button>
              </div>
            </div>

            {verifiedLog && (
              <div className="ok-box" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong>✓ Connection Verified!</strong> Log <code className="mono">{verifiedLog.id}</code> stored for service <code className="mono">{verifiedLog.service}</code>.
                </div>
                <span className="pill pill-green">STREAM READY</span>
              </div>
            )}

            <pre className="code-block mono" style={{ whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.6, margin: 0 }}>
              {snippets[sdkTab]}
            </pre>
          </div>
        </div>
      </div>

      {showCreate && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setShowCreate(false)}>
          <div className="modal">
            <div className="modal-title">Create API key</div>
            <div className="field">
              <label className="label">Key name</label>
              <input className="input" placeholder="Production" value={keyName} onChange={(e) => setKeyName(e.target.value)} autoFocus />
            </div>
            <div style={{ fontSize: 11, fontFamily: 'DM Mono', color: 'var(--muted)', background: 'var(--bg3)', padding: '10px 12px', borderRadius: 6, marginBottom: 16, lineHeight: 1.7 }}>
              The raw key is shown <strong style={{ color: 'var(--text)' }}>once</strong> after creation and automatically populated in the integration snippets.
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setShowCreate(false)}>Cancel</button>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => create.mutate()} disabled={create.isPending}>
                {create.isPending ? 'Creating…' : 'Create key'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
