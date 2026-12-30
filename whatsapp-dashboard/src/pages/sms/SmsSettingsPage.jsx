import React, { useState, useEffect } from 'react'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'

export default function SmsSettingsPage() {
  const { notify } = useAuth()
  const [retentionDays, setRetentionDays] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const load = async () => {
      try {
        setLoading(true)
        const token = getToken()
        const res = await fetch('/api/sms/user-settings', {
          headers: token ? { Authorization: `Bearer ${token}` } : {}
        }).then(r => r.json())
        if (res.success && res.settings) {
          const d = Number(res.settings.retentionDays || 0)
          setRetentionDays(d > 0 ? String(d) : '')
        }
      } catch (err) {
        notify('Settings load error: ' + err.message)
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [])

  const handleSave = async (e) => {
    e.preventDefault()
    try {
      setSaving(true)
      const token = getToken()
      const daysVal = retentionDays.trim() === '' ? 0 : Math.max(0, parseInt(retentionDays, 10) || 0)
      const res = await fetch('/api/sms/user-settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ retentionDays: daysVal })
      }).then(r => r.json())

      if (res.success) {
        setRetentionDays(daysVal > 0 ? String(daysVal) : '')
        notify(res.message || 'Settings saved successfully!')
      } else {
        notify(res.message || 'Save failed')
      }
    } catch (err) {
      notify('Save error: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">MOBILE SMS SETTINGS</span>
          <h1>SMS Settings</h1>
          <p>Apne account ke Mobile SMS data ki auto-delete validity set karein</p>
        </div>
      </div>

      <div className="card" style={{ maxWidth: 640 }}>
        <div className="card-head">
          <div>
            <h3>🗑️ Auto Data Delete Setting</h3>
            <p>Har user apne account ke liye alag-alag auto-delete days set kar sakta hai</p>
          </div>
          <span className="badge success">
            {retentionDays && Number(retentionDays) > 0 ? `${retentionDays} Days` : '♾️ Unlimited'}
          </span>
        </div>

        <form onSubmit={handleSave} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {loading ? (
            <div style={{ color: '#64748b', fontSize: 13 }}>Loading settings...</div>
          ) : (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <label style={{ fontWeight: 700, fontSize: 14, color: '#0f172a', minWidth: 165 }}>
                  Data Delete After (Days):
                </label>
                <input
                  type="number"
                  min="0"
                  max="3650"
                  className="input"
                  style={{ width: 180 }}
                  placeholder="0 = Unlimited"
                  value={retentionDays}
                  onChange={e => setRetentionDays(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn primary"
                  disabled={saving}
                >
                  {saving ? 'Saving...' : '💾 Save'}
                </button>
              </div>

              <div style={{ padding: '12px 14px', borderRadius: 10, background: '#f0f9ff', border: '1px solid #bae6fd', color: '#0c4a6e', fontSize: 12.5, lineHeight: 1.6 }}>
                • यदि आप कोई नंबर (जैसे <strong>7</strong> या <strong>30</strong>) डालकर <strong>Save</strong> करते हैं, तो केवल आपके अकाउंट का SMS डेटा (Inbox, Sent Reports, Webhook Logs) उतने दिनों के बाद अपने-आप डिलीट हो जाएगा।<br />
                • यदि आप इसे <strong>खाली</strong> छोड़ते हैं या <strong>0</strong> सेव करते हैं, तो आपका डेटा <strong>Unlimited (कभी डिलीट नहीं)</strong> रहेगा।
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  )
}
