import React, { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'

function formatCallSimLabel(pref) {
  if (pref === 0) return 'Only SIM 1'
  if (pref === 1) return 'Only SIM 2'
  if (pref === -2) return 'Calling OFF'
  return 'SIM 1 + SIM 2 (Auto)'
}

export default function VoiceDevicesPage() {
  const { notify } = useAuth()
  const navigate = useNavigate()
  const [devices, setDevices] = useState([])
  const [loading, setLoading] = useState(true)

  const loadDevices = async () => {
    try {
      setLoading(true)
      const token = getToken()
      const res = await fetch('/api/voice/devices', {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      }).then(r => r.json())
      if (res.success) {
        setDevices(res.devices || [])
      }
    } catch (err) {
      notify('Devices fetch error: ' + err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadDevices()
    const timer = setInterval(loadDevices, 8000)
    return () => clearInterval(timer)
  }, [])

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">CALLING GATEWAY · MY DEVICE</span>
          <h1>Connected Android Phones</h1>
          <p>View connected phones, SIM numbers, SIM selection, online status &amp; calling availability</p>
        </div>
        <div className="actions">
          <a
            href="/download/ERS-SMS-Gateway.apk"
            download="ERS-SMS-Gateway.apk"
            className="btn"
          >
            ⬇ Download Gateway APK
          </a>
          <button type="button" className="btn" onClick={loadDevices} disabled={loading}>
            ↻ Refresh Devices
          </button>
          <button type="button" className="btn primary" onClick={() => navigate('/sms/devices')}>
            + Pair New Android Phone
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <h3>Android Calling Devices</h3>
            <p>{devices.length} device(s) synced</p>
          </div>
          <span className="badge success">{devices.filter(d => d.is_online).length} Online</span>
        </div>
        <div className="card-body" style={{ padding: 0 }}>
          {devices.length === 0 ? (
            <div className="empty">
              <div style={{ fontSize: 36, marginBottom: 8 }}>📞</div>
              <strong>Koi Android Device Connected Nahi Hai</strong>
              <p>ERS Gateway APK download karke QR scan karein, phir device yahan automatic show hoga.</p>
              <div style={{ marginTop: 12, display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                <a
                  href="/download/ERS-SMS-Gateway.apk"
                  download="ERS-SMS-Gateway.apk"
                  className="btn primary"
                >
                  ⬇ Download Gateway APK
                </a>
                <button type="button" className="btn" onClick={() => navigate('/sms/devices')}>
                  📷 Scan QR to Pair
                </button>
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Device Name</th>
                    <th>SIM Cards &amp; Number</th>
                    <th>SIM Selection</th>
                    <th>Online / Offline</th>
                    <th>Calling Availability</th>
                    <th>Today Calls</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.map(dev => {
                    const sims = Array.isArray(dev.simCards) ? dev.simCards : []
                    const available = Boolean(dev.is_online && dev.callingEnabled)
                    return (
                      <tr key={dev.device_id}>
                        <td>
                          <div style={{ fontWeight: 800, color: '#be123c' }}>{dev.device_name || 'Android Phone'}</div>
                          <div style={{ fontSize: 10, color: '#64748b' }}>{dev.device_id}</div>
                          <div style={{ fontSize: 10, color: '#64748b' }}>🔋 {dev.battery_level ?? 100}%</div>
                        </td>
                        <td>
                          {sims.length > 0 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              {sims.map((s, idx) => (
                                <span key={idx} className="badge" style={{ background: 'rgba(225,29,72,0.08)', color: '#be123c', fontSize: 10 }}>
                                  SIM {(s.slotIndex ?? idx) + 1}: {s.carrierName || s.displayName || 'Active'} {s.phoneNumber ? `(${s.phoneNumber})` : ''}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span style={{ fontSize: 11, color: '#64748b' }}>Dual SIM Ready</span>
                          )}
                        </td>
                        <td>
                          <span className="badge" style={{ background: 'rgba(15,23,42,0.06)', color: '#0f172a' }}>
                            {formatCallSimLabel(dev.callSimPreference)}
                          </span>
                        </td>
                        <td>
                          <span className={`badge ${dev.is_online ? 'success' : 'failed'}`}>
                            {dev.is_online ? '🟢 Online' : '🔴 Offline'}
                          </span>
                        </td>
                        <td>
                          <span className={`badge ${available ? 'success' : 'failed'}`}>
                            {available ? '✓ Ready for Calling' : (!dev.is_online ? 'Device Offline' : 'Disabled in App')}
                          </span>
                        </td>
                        <td>
                          <strong>{dev.todayCalls || 0}</strong>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
