import React, { useState, useEffect } from 'react'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'

export default function VoiceSettingsPage() {
  const { notify, currentUser } = useAuth()
  const [maxCallsPerDevice, setMaxCallsPerDevice] = useState(100)
  const [retryLimit, setRetryLimit] = useState(1)
  const [callTimeoutSec, setCallTimeoutSec] = useState(35)
  const [dailyUsageLimit, setDailyUsageLimit] = useState(500)
  const [optouts, setOptouts] = useState([])
  const [newOptoutPhone, setNewOptoutPhone] = useState('')
  const [newOptoutReason, setNewOptoutReason] = useState('')
  const [saving, setSaving] = useState(false)

  const authHeaders = () => {
    const token = getToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  const loadSettings = async () => {
    try {
      const res = await fetch('/api/voice/settings', { headers: authHeaders() }).then(r => r.json())
      if (res.success && res.settings) {
        setMaxCallsPerDevice(res.settings.max_calls_per_device ?? 100)
        setRetryLimit(res.settings.retry_limit ?? 1)
        setCallTimeoutSec(res.settings.call_timeout_sec ?? 35)
        setDailyUsageLimit(res.settings.daily_usage_limit ?? 500)
        setOptouts(res.optouts || [])
      }
    } catch (err) {
      notify('Settings load error: ' + err.message)
    }
  }

  useEffect(() => {
    loadSettings()
  }, [])

  const handleSaveSettings = async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await fetch('/api/voice/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          maxCallsPerDevice: Number(maxCallsPerDevice),
          retryLimit: Number(retryLimit),
          callTimeoutSec: Number(callTimeoutSec),
          dailyUsageLimit: Number(dailyUsageLimit)
        })
      }).then(r => r.json())
      if (res.success) notify('Voice Call settings saved!')
      else notify('Save failed: ' + res.message)
    } catch (err) {
      notify('Error: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  const handleAddOptout = async (e) => {
    e.preventDefault()
    if (!newOptoutPhone.trim()) return
    try {
      const res = await fetch('/api/voice/optouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ phoneNumber: newOptoutPhone.trim(), reason: newOptoutReason.trim() || 'User Opt-Out' })
      }).then(r => r.json())
      if (res.success) {
        setOptouts(res.optouts || [])
        setNewOptoutPhone('')
        setNewOptoutReason('')
        notify('Number added to Opt-out list.')
      } else {
        notify(res.message || 'Failed adding opt-out')
      }
    } catch (err) {
      notify('Error: ' + err.message)
    }
  }

  const handleRemoveOptout = async (phone) => {
    try {
      const res = await fetch(`/api/voice/optouts/${encodeURIComponent(phone)}`, {
        method: 'DELETE',
        headers: authHeaders()
      }).then(r => r.json())
      if (res.success) {
        setOptouts(res.optouts || [])
        notify('Removed from Opt-out list.')
      }
    } catch (err) {}
  }

  const apiToken = currentUser?.apiToken || getToken() || ''

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">CALLING GATEWAY · SETTINGS</span>
          <h1>Voice Call Settings &amp; Limits</h1>
          <p>Configure device limits, retry rules, API keys &amp; consent/opt-out management</p>
        </div>
      </div>

      <div className="split" style={{ gridTemplateColumns: '1fr 1fr', gap: 20 }}>
        {/* Limits Form */}
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Calling Limits &amp; Retry Rules</h3>
              <p>Safety controls per device &amp; daily quota</p>
            </div>
          </div>
          <form onSubmit={handleSaveSettings} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="field">
              <label>Maximum Calls per Device (Daily)</label>
              <input type="number" min={1} className="input" value={maxCallsPerDevice} onChange={e => setMaxCallsPerDevice(e.target.value)} />
            </div>
            <div className="field">
              <label>Retry Limit (Auto Retry on Busy/No Answer)</label>
              <input type="number" min={0} max={5} className="input" value={retryLimit} onChange={e => setRetryLimit(e.target.value)} />
            </div>
            <div className="field">
              <label>Call Timeout (Seconds)</label>
              <input type="number" min={10} max={90} className="input" value={callTimeoutSec} onChange={e => setCallTimeoutSec(e.target.value)} />
            </div>
            <div className="field">
              <label>Daily Usage Limit (Total Calls/Day)</label>
              <input type="number" min={1} className="input" value={dailyUsageLimit} onChange={e => setDailyUsageLimit(e.target.value)} />
            </div>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? 'Saving...' : 'Save Voice Settings'}
            </button>

            {/* API Key Card */}
            <div style={{ marginTop: 10, padding: 12, borderRadius: 12, background: 'rgba(225,29,72,0.05)', border: '1px solid rgba(225,29,72,0.18)' }}>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#be123c', marginBottom: 4 }}>API KEY / TOKEN</div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input className="input" readOnly value={apiToken} style={{ fontSize: 11 }} />
                <button
                  type="button"
                  className="btn"
                  onClick={() => { navigator.clipboard.writeText(apiToken); notify('API Key copied!') }}
                >
                  Copy
                </button>
              </div>
            </div>
          </form>
        </div>

        {/* Consent / Opt-out Management */}
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Consent / Opt-out Management</h3>
              <p>Blocked numbers will never be dialed</p>
            </div>
            <span className="badge">{optouts.length} Blocked</span>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <form onSubmit={handleAddOptout} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 140 }}
                placeholder="10-digit Mobile No"
                value={newOptoutPhone}
                onChange={e => setNewOptoutPhone(e.target.value)}
                required
              />
              <input
                className="input"
                style={{ flex: 1, minWidth: 120 }}
                placeholder="Reason (optional)"
                value={newOptoutReason}
                onChange={e => setNewOptoutReason(e.target.value)}
              />
              <button type="submit" className="btn primary">+ Add Opt-out</button>
            </form>

            {optouts.length === 0 ? (
              <div style={{ padding: 20, textAlign: 'center', color: '#64748b', fontSize: 12 }}>
                No opted-out numbers added yet.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Mobile Number</th>
                      <th>Reason</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {optouts.map(o => (
                      <tr key={o.id}>
                        <td><strong>{o.phone_number}</strong></td>
                        <td style={{ fontSize: 11 }}>{o.reason}</td>
                        <td>
                          <button type="button" className="btn" style={{ padding: '4px 8px', fontSize: 10, color: '#dc2626' }} onClick={() => handleRemoveOptout(o.phone_number)}>
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
