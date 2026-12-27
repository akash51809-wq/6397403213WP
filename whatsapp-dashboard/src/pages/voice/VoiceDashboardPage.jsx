import React, { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'

export default function VoiceDashboardPage() {
  const { notify } = useAuth()
  const navigate = useNavigate()
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState({
    todayTotal: 0,
    answered: 0,
    failed: 0,
    pending: 0,
    onlineDevices: 0,
    totalDevices: 0,
    plan: { name: 'Active Voice Gateway', expiresAt: null, status: 'Active' }
  })

  const loadDashboard = async () => {
    try {
      setLoading(true)
      const token = getToken()
      const res = await fetch('/api/voice/dashboard', {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      }).then(r => r.json())
      if (res.success && res.data) {
        setData(res.data)
      } else if (res.message) {
        notify(res.message)
      }
    } catch (err) {
      notify('Dashboard load error: ' + err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadDashboard()
    const timer = setInterval(loadDashboard, 10000)
    return () => clearInterval(timer)
  }, [])

  const expiryStr = data.plan?.expiresAt
    ? new Date(data.plan.expiresAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : 'Unlimited / Active'

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">ANDROID VOICE CALL GATEWAY</span>
          <h1>Voice Call Dashboard</h1>
          <p>Real-time automated voice campaigns, SIM calling status &amp; live call analytics</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={loadDashboard} disabled={loading}>
            ↻ {loading ? 'Refreshing...' : 'Refresh'}
          </button>
          <button type="button" className="btn primary" onClick={() => navigate('/voice/campaigns')}>
            📢 New Voice Campaign
          </button>
        </div>
      </div>

      {/* Active Plan Banner */}
      <div className="card" style={{ marginBottom: 18, borderLeft: '4px solid #e11d48' }}>
        <div className="card-body" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ fontSize: 11, fontWeight: 800, color: '#e11d48', letterSpacing: 0.6 }}>CURRENT PLAN</div>
            <div style={{ fontSize: 18, fontWeight: 800, marginTop: 2 }}>{data.plan?.name || 'Voice Gateway Plan'}</div>
            <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
              Validity: <strong>{expiryStr}</strong> · Connected Devices: <strong>{data.onlineDevices}/{data.totalDevices} Online</strong>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="badge success">{data.plan?.status || 'Active'}</span>
            <button type="button" className="btn" onClick={() => navigate('/voice/devices')}>📱 My Devices</button>
          </div>
        </div>
      </div>

      {/* Today Real Database Stats */}
      <div className="stats-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14, marginBottom: 20 }}>
        <div className="stat">
          <span>TODAY TOTAL CALL</span>
          <strong>{data.todayTotal}</strong>
          <small>All calls queued/dialed today</small>
        </div>
        <div className="stat">
          <span>ANSWERED</span>
          <strong style={{ color: '#16a34a' }}>{data.answered}</strong>
          <small>Connected &amp; answered calls</small>
        </div>
        <div className="stat">
          <span>FAILED / BUSY / NO ANSWER</span>
          <strong style={{ color: '#dc2626' }}>{data.failed}</strong>
          <small>Unanswered, busy or rejected</small>
        </div>
        <div className="stat">
          <span>PENDING / ACTIVE</span>
          <strong style={{ color: '#d97706' }}>{data.pending}</strong>
          <small>Queued, dialing or ringing</small>
        </div>
      </div>

      {/* Quick Actions */}
      <div className="card">
        <div className="card-head">
          <div>
            <h3>Quick Voice Gateway Actions</h3>
            <p>Manage connected Android phones, campaigns, reports &amp; API</p>
          </div>
        </div>
        <div className="card-body" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="btn primary" onClick={() => navigate('/voice/campaigns')}>📢 Start Voice Campaign</button>
          <button type="button" className="btn" onClick={() => navigate('/voice/devices')}>📱 Check Connected Devices</button>
          <button type="button" className="btn" onClick={() => navigate('/voice/reports')}>📊 Call Reports &amp; Excel</button>
          <button type="button" className="btn" onClick={() => navigate('/voice/settings')}>⚙ Limits &amp; Opt-out Settings</button>
          <button type="button" className="btn" onClick={() => navigate('/voice/api-docs')}>🔑 Voice Call API Docs</button>
        </div>
      </div>
    </div>
  )
}
