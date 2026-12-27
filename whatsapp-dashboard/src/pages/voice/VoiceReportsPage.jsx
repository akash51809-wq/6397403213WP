import React, { useState, useEffect } from 'react'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'

export default function VoiceReportsPage() {
  const { notify } = useAuth()
  const [calls, setCalls] = useState([])
  const [deviceSummary, setDeviceSummary] = useState([])
  const [campaignSummary, setCampaignSummary] = useState([])
  const [statusFilter, setStatusFilter] = useState('')
  const [deviceFilter, setDeviceFilter] = useState('')
  const [campaignFilter, setCampaignFilter] = useState('')
  const [activeTab, setActiveTab] = useState('history') // 'history' | 'device' | 'campaign'
  const [loading, setLoading] = useState(true)

  const authHeaders = () => {
    const token = getToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  const loadReports = async () => {
    try {
      setLoading(true)
      const qs = new URLSearchParams()
      if (statusFilter) qs.set('status', statusFilter)
      if (deviceFilter) qs.set('deviceId', deviceFilter)
      if (campaignFilter) qs.set('campaignId', campaignFilter)

      const res = await fetch(`/api/voice/reports?${qs.toString()}`, { headers: authHeaders() }).then(r => r.json())
      if (res.success) {
        setCalls(res.calls || [])
        setDeviceSummary(res.deviceSummary || [])
        setCampaignSummary(res.campaignSummary || [])
      }
    } catch (err) {
      notify('Reports load error: ' + err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadReports()
  }, [statusFilter, deviceFilter, campaignFilter])

  const handleDownloadExcel = async () => {
    try {
      const qs = new URLSearchParams()
      if (statusFilter) qs.set('status', statusFilter)
      if (deviceFilter) qs.set('deviceId', deviceFilter)
      if (campaignFilter) qs.set('campaignId', campaignFilter)

      const res = await fetch(`/api/voice/reports/export?${qs.toString()}`, { headers: authHeaders() })
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `voice-call-reports-${Date.now()}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      notify('Excel download failed: ' + err.message)
    }
  }

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">CALLING GATEWAY · ANALYTICS</span>
          <h1>Call Reports &amp; History</h1>
          <p>Call History, Answered / Failed / Busy breakdown, Call Duration, Device &amp; Campaign reports</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={loadReports} disabled={loading}>
            ↻ Refresh
          </button>
          <button type="button" className="btn primary" onClick={handleDownloadExcel}>
            📥 Download Excel
          </button>
        </div>
      </div>

      {/* Tabs + Filters */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-body" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className={`btn ${activeTab === 'history' ? 'primary' : ''}`} onClick={() => setActiveTab('history')}>
              📋 Call History ({calls.length})
            </button>
            <button type="button" className={`btn ${activeTab === 'device' ? 'primary' : ''}`} onClick={() => setActiveTab('device')}>
              📱 Device-wise Report
            </button>
            <button type="button" className={`btn ${activeTab === 'campaign' ? 'primary' : ''}`} onClick={() => setActiveTab('campaign')}>
              📢 Campaign-wise Report
            </button>
          </div>

          {activeTab === 'history' && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select className="select" style={{ width: 160 }} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
                <option value="">All Status</option>
                <option value="ANSWERED">Answered</option>
                <option value="BUSY">Busy</option>
                <option value="REJECTED">Rejected</option>
                <option value="NO_ANSWER">No Answer</option>
                <option value="FAILED">Failed</option>
                <option value="QUEUED">Queued / Pending</option>
              </select>
            </div>
          )}
        </div>
      </div>

      {/* Tab Content */}
      <div className="card">
        <div className="card-body" style={{ padding: 0 }}>
          {activeTab === 'history' && (
            calls.length === 0 ? (
              <div className="empty">
                <div style={{ fontSize: 32, marginBottom: 6 }}>📊</div>
                <strong>No Call History Found</strong>
                <p>Dial a voice campaign or API call to see real-time call logs here.</p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Device / SIM</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Attempt</th>
                      <th>Campaign</th>
                      <th>Time (IST)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {calls.map(c => (
                      <tr key={c.call_id}>
                        <td><strong>{c.phone_number}</strong></td>
                        <td>
                          <div style={{ fontSize: 11 }}>{c.device_id || '—'}</div>
                          <div style={{ fontSize: 10, color: '#64748b' }}>SIM {c.sim_slot === 0 ? 'Auto' : c.sim_slot}</div>
                        </td>
                        <td>
                          <span className={`badge ${c.status === 'ANSWERED' || c.status === 'ENDED' ? 'success' : (c.status === 'QUEUED' || c.status === 'DIALING' || c.status === 'RINGING' ? 'info' : 'failed')}`}>
                            {c.status}
                          </span>
                        </td>
                        <td><strong>{c.duration_sec || 0}s</strong></td>
                        <td>{c.attempt || 1}</td>
                        <td style={{ fontSize: 11 }}>{c.campaign_id || 'Direct / API'}</td>
                        <td style={{ fontSize: 11, color: '#64748b' }}>{c.createdAtFormatted}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {activeTab === 'device' && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Device ID</th>
                    <th>Total Calls</th>
                    <th>Answered</th>
                    <th>Failed / Busy</th>
                    <th>Total Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {deviceSummary.length === 0 ? (
                    <tr><td colSpan={5} style={{ textAlign: 'center', padding: 24, color: '#64748b' }}>No device call data yet</td></tr>
                  ) : deviceSummary.map((d, i) => (
                    <tr key={i}>
                      <td><strong>{d.deviceId || 'Unassigned'}</strong></td>
                      <td>{d.total}</td>
                      <td style={{ color: '#16a34a', fontWeight: 700 }}>{d.answered}</td>
                      <td style={{ color: '#dc2626', fontWeight: 700 }}>{d.failed}</td>
                      <td>{d.totalDurationSec || 0}s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {activeTab === 'campaign' && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Campaign</th>
                    <th>Total Calls</th>
                    <th>Answered</th>
                    <th>Failed / Busy</th>
                    <th>Total Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {campaignSummary.length === 0 ? (
                    <tr><td colSpan={5} style={{ textAlign: 'center', padding: 24, color: '#64748b' }}>No campaign call data yet</td></tr>
                  ) : campaignSummary.map((c, i) => (
                    <tr key={i}>
                      <td><strong>{c.campaignName || 'Direct / API'}</strong></td>
                      <td>{c.total}</td>
                      <td style={{ color: '#16a34a', fontWeight: 700 }}>{c.answered}</td>
                      <td style={{ color: '#dc2626', fontWeight: 700 }}>{c.failed}</td>
                      <td>{c.totalDurationSec || 0}s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
