import { useState, useEffect, useCallback } from 'react'
import { api } from '../../services/api'
import { useAuth } from '../../context/AuthContext'

const SERVICES = [
  {
    id: 'whatsapp',
    label: 'WhatsApp',
    title: 'WhatsApp Automation Demo',
    icon: '💬',
    color: '#16a34a',
    bg: '#f0fdf4',
    border: '#bbf7d0',
    hitLabel: 'Number of Hits (Messages Allowed)',
    hitPlaceholder: '100',
    desc: 'नए साइनअप या डैशबोर्ड से WhatsApp डेमो लेने पर यूज़र को मिलने वाले मैसेज हिट्स, वैलिडिटी (दिन या Hits खत्म होने तक) और डिवाइस संख्या तय करें।'
  },
  {
    id: 'sms',
    label: 'Mobile SMS',
    title: 'Mobile SMS Gateway Demo',
    icon: '📱',
    color: '#0284c7',
    bg: '#f0f9ff',
    border: '#bae6fd',
    hitLabel: 'Number of Hits (SMS Allowed)',
    hitPlaceholder: '50',
    desc: 'Mobile SMS Gateway डेमो के लिए कुल SMS हिट्स और वैलिडिटी मोड (Fixed Days या Till Hit Validity) सेट करें।'
  },
  {
    id: 'plan',
    label: 'Plan API',
    title: 'Plan API (Lookup & Plans) Demo',
    icon: '⚡',
    color: '#d97706',
    bg: '#fffbeb',
    border: '#fde68a',
    hitLabel: 'Number of Hits (API Calls Allowed)',
    hitPlaceholder: '100',
    desc: 'Plan API डेमो के लिए फ्री API हिट्स की संख्या और वैलिडिटी सेट करें।'
  },
  {
    id: 'gst',
    label: 'GST+',
    title: 'GST+ Verification Demo',
    icon: '🏛️',
    color: '#7c3aed',
    bg: '#faf5ff',
    border: '#e9d5ff',
    hitLabel: 'Number of Hits (GST Checks Allowed)',
    hitPlaceholder: '20',
    desc: 'GST+ वेरिफिकेशन डेमो के लिए मिलने वाले GST चेक हिट्स और वैलिडिटी मोड सेट करें।'
  }
]

const DEFAULT_DEMO_STATE = {
  whatsapp: { enabled: true, planName: 'Demo Plan', validityMode: 'days', demoDays: 7, hits: 100, devices: 1 },
  sms:      { enabled: true, planName: 'SMS Demo Plan', validityMode: 'days', demoDays: 7, hits: 50 },
  plan:     { enabled: true, planName: 'Plan API Demo', validityMode: 'days', demoDays: 7, hits: 100 },
  gst:      { enabled: true, planName: 'GST Demo', validityMode: 'days', demoDays: 7, hits: 20 }
}

export default function AdminManageDemoPage({ notify: propNotify }) {
  const { notify: authNotify } = useAuth()
  const notify = propNotify || authNotify

  const [activeService, setActiveService] = useState('whatsapp')
  const [form, setForm] = useState(DEFAULT_DEMO_STATE)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const loadSettings = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api('/api/settings/demo')
      const s = res?.settings || res?.data
      if (s) {
        setForm({
          whatsapp: {
            enabled: s.whatsapp?.enabled !== false,
            planName: s.whatsapp?.planName || 'Demo Plan',
            validityMode: s.whatsapp?.validityMode === 'till_hits' ? 'till_hits' : 'days',
            demoDays: Number(s.whatsapp?.demoDays || 7),
            hits: Number(s.whatsapp?.hits ?? 100),
            devices: Number(s.whatsapp?.devices || 1)
          },
          sms: {
            enabled: s.sms?.enabled !== false,
            planName: s.sms?.planName || 'SMS Demo Plan',
            validityMode: s.sms?.validityMode === 'till_hits' ? 'till_hits' : 'days',
            demoDays: Number(s.sms?.demoDays || 7),
            hits: Number(s.sms?.hits ?? 50)
          },
          plan: {
            enabled: s.plan?.enabled !== false,
            planName: s.plan?.planName || 'Plan API Demo',
            validityMode: s.plan?.validityMode === 'till_hits' ? 'till_hits' : 'days',
            demoDays: Number(s.plan?.demoDays || 7),
            hits: Number(s.plan?.hits ?? 100)
          },
          gst: {
            enabled: s.gst?.enabled !== false,
            planName: s.gst?.planName || 'GST Demo',
            validityMode: s.gst?.validityMode === 'till_hits' ? 'till_hits' : 'days',
            demoDays: Number(s.gst?.demoDays || 7),
            hits: Number(s.gst?.hits ?? s.gst?.trialBalance ?? 20)
          }
        })
      }
    } catch (err) {
      notify('डेमो सेटिंग्स लोड करने में त्रुटि: ' + (err.message || err))
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    loadSettings()
  }, [loadSettings])

  const updateCurrent = (field, val) => {
    setForm(prev => ({
      ...prev,
      [activeService]: {
        ...prev[activeService],
        [field]: val
      }
    }))
  }

  const handleSave = async (e) => {
    e?.preventDefault()
    setSaving(true)
    try {
      const payload = {
        whatsapp: {
          ...form.whatsapp,
          demoDays: Math.max(1, parseInt(form.whatsapp.demoDays, 10) || 7),
          hits: Math.max(0, parseInt(form.whatsapp.hits, 10) || 0),
          devices: Math.min(10, Math.max(1, parseInt(form.whatsapp.devices, 10) || 1)),
          dailyLimit: `${Math.max(0, parseInt(form.whatsapp.hits, 10) || 0)}/Day`
        },
        sms: {
          ...form.sms,
          demoDays: Math.max(1, parseInt(form.sms.demoDays, 10) || 7),
          hits: Math.max(0, parseInt(form.sms.hits, 10) || 0),
          dailyLimit: `${Math.max(0, parseInt(form.sms.hits, 10) || 0)}/Day`
        },
        plan: {
          ...form.plan,
          demoDays: Math.max(1, parseInt(form.plan.demoDays, 10) || 7),
          hits: Math.max(0, parseInt(form.plan.hits, 10) || 0)
        },
        gst: {
          ...form.gst,
          demoDays: Math.max(1, parseInt(form.gst.demoDays, 10) || 7),
          hits: Math.max(0, parseInt(form.gst.hits, 10) || 0),
          trialBalance: Math.max(0, parseInt(form.gst.hits, 10) || 0)
        }
      }
      const res = await api('/api/settings/demo', {
        method: 'POST',
        body: JSON.stringify(payload)
      })
      if (res?.success) {
        notify('सभी सर्विसेज की Demo Plan सेटिंग्स सफलतापूर्वक सेव हो गईं!')
        await loadSettings()
      } else {
        notify(res?.message || 'Save failed')
      }
    } catch (err) {
      notify('सेव करने में त्रुटि: ' + (err.message || err))
    } finally {
      setSaving(false)
    }
  }

  const meta = SERVICES.find(s => s.id === activeService) || SERVICES[0]
  const cur = form[activeService] || DEFAULT_DEMO_STATE[activeService]

  return (
    <section className="content fade-in" style={{ maxWidth: 1050, margin: '0 auto', paddingBottom: 32 }}>
      {/* Page Header */}
      <div
        className="card"
        style={{
          padding: '20px 24px',
          marginBottom: 20,
          borderRadius: 16,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 16
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 20, fontWeight: 800, color: 'var(--text-main, #1e293b)' }}>
            🎁 Manage Demo Plan
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#64748b' }}>
            नए यूज़र्स और डैशबोर्ड 1-Time डेमो क्लेम के लिए सभी 4 सर्विसेज के Hits, Days / Till-Hit Validity और डिवाइस लिमिट यहाँ से सेट करें।
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleSave}
          disabled={saving || loading}
          style={{
            height: 42,
            padding: '0 22px',
            borderRadius: 10,
            fontWeight: 700,
            fontSize: 13.5
          }}
        >
          {saving ? 'Saving…' : '💾 Save Demo Settings'}
        </button>
      </div>

      {/* Top 4 Service Selector Buttons */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
          gap: 12,
          marginBottom: 20
        }}
      >
        {SERVICES.map(srv => {
          const isSelected = activeService === srv.id
          const cfg = form[srv.id]
          const isEnabled = cfg?.enabled !== false
          return (
            <button
              key={srv.id}
              type="button"
              onClick={() => setActiveService(srv.id)}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '14px 16px',
                borderRadius: 14,
                cursor: 'pointer',
                textAlign: 'left',
                border: isSelected ? `2px solid ${srv.color}` : '1.5px solid var(--border-color, #e2e8f0)',
                background: isSelected ? srv.bg : 'var(--card-bg, #ffffff)',
                boxShadow: isSelected ? `0 6px 18px ${srv.color}22` : '0 2px 6px rgba(15,23,42,0.03)',
                transition: 'all 0.16s ease'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ fontSize: 22 }}>{srv.icon}</span>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 800, color: isSelected ? srv.color : 'var(--text-main, #1e293b)' }}>
                    {srv.label}
                  </div>
                  <div style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>
                    {cfg?.hits ?? 0} Hits · {cfg?.validityMode === 'till_hits' ? 'Till Hits' : `${cfg?.demoDays || 7} Days`}
                    {srv.id === 'whatsapp' ? ` · ${cfg?.devices || 1} Dev` : ''}
                  </div>
                </div>
              </div>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 800,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: isEnabled ? '#dcfce7' : '#f1f5f9',
                  color: isEnabled ? '#15803d' : '#64748b'
                }}
              >
                {isEnabled ? 'ON' : 'OFF'}
              </span>
            </button>
          )
        })}
      </div>

      {/* Active Service Editor Form */}
      <form
        onSubmit={handleSave}
        className="card"
        style={{
          borderRadius: 16,
          overflow: 'hidden',
          border: `1.5px solid ${meta.border}`
        }}
      >
        <div
          style={{
            padding: '18px 24px',
            background: meta.bg,
            borderBottom: `1px solid ${meta.border}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ fontSize: 26 }}>{meta.icon}</span>
            <div>
              <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 800, color: meta.color }}>
                {meta.title}
              </h3>
              <p style={{ margin: '2px 0 0', fontSize: 12.5, color: '#475569' }}>
                {meta.desc}
              </p>
            </div>
          </div>

          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              background: '#ffffff',
              padding: '6px 14px',
              borderRadius: 10,
              border: '1px solid #e2e8f0',
              fontWeight: 700,
              fontSize: 13,
              cursor: 'pointer'
            }}
          >
            <input
              type="checkbox"
              checked={cur.enabled !== false}
              onChange={e => updateCurrent('enabled', e.target.checked)}
              style={{ width: 16, height: 16, accentColor: meta.color }}
            />
            <span>{cur.enabled !== false ? '🟢 Demo Active' : '⚪ Demo Disabled'}</span>
          </label>
        </div>

        <div style={{ padding: '24px' }}>
          {loading ? (
            <div style={{ padding: 32, textAlign: 'center', color: '#64748b' }}>Loading demo configuration...</div>
          ) : (
            <>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
                  gap: 18
                }}
              >
                {/* Plan Name */}
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 6 }}>
                    DEMO PLAN NAME
                  </label>
                  <input
                    type="text"
                    className="form-control"
                    value={cur.planName}
                    onChange={e => updateCurrent('planName', e.target.value)}
                    placeholder="Demo Plan"
                    style={{ height: 42, borderRadius: 10, width: '100%', padding: '0 12px', border: '1px solid #cbd5e1' }}
                  />
                </div>

                {/* Number of Hits */}
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 6 }}>
                    {meta.hitLabel.toUpperCase()}
                  </label>
                  <input
                    type="number"
                    min="0"
                    className="form-control"
                    value={cur.hits}
                    onChange={e => updateCurrent('hits', e.target.value)}
                    placeholder={meta.hitPlaceholder}
                    style={{ height: 42, borderRadius: 10, width: '100%', padding: '0 12px', border: '1px solid #cbd5e1', fontWeight: 700 }}
                  />
                </div>

                {/* Validity Mode Selector */}
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 6 }}>
                    VALIDITY TYPE (DAYS OR TILL HIT VALIDITY)
                  </label>
                  <select
                    className="form-control"
                    value={cur.validityMode}
                    onChange={e => updateCurrent('validityMode', e.target.value)}
                    style={{ height: 42, borderRadius: 10, width: '100%', padding: '0 12px', border: '1px solid #cbd5e1', fontWeight: 700 }}
                  >
                    <option value="days">📅 Fixed Days Allowed (दिनों तक मान्य)</option>
                    <option value="till_hits">♾️ Till Hit Validity (जब तक Hits खत्म न हों)</option>
                  </select>
                </div>

                {/* Days Allowed */}
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 6 }}>
                    NUMBER OF DAYS ALLOWED
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="3650"
                    disabled={cur.validityMode === 'till_hits'}
                    value={cur.validityMode === 'till_hits' ? '' : cur.demoDays}
                    onChange={e => updateCurrent('demoDays', e.target.value)}
                    placeholder={cur.validityMode === 'till_hits' ? 'Till Hits Exhausted' : '7'}
                    style={{
                      height: 42,
                      borderRadius: 10,
                      width: '100%',
                      padding: '0 12px',
                      border: '1px solid #cbd5e1',
                      background: cur.validityMode === 'till_hits' ? '#f1f5f9' : '#ffffff',
                      fontWeight: 700
                    }}
                  />
                  {cur.validityMode === 'till_hits' && (
                    <small style={{ color: meta.color, fontWeight: 600, display: 'block', marginTop: 4 }}>
                      समय सीमा अनलिमिटेड रहेगी — यूज़र के पास ऊपर तय किए गए {cur.hits || 0} Hits समाप्त होने तक डेमो चलेगा।
                    </small>
                  )}
                </div>

                {/* WhatsApp Device Limit */}
                {activeService === 'whatsapp' && (
                  <div>
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#166534', marginBottom: 6 }}>
                      📱 ALLOWED WHATSAPP DEVICES (कितने डिवाइस)
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="10"
                      value={cur.devices ?? 1}
                      onChange={e => updateCurrent('devices', e.target.value)}
                      placeholder="1"
                      style={{
                        height: 42,
                        borderRadius: 10,
                        width: '100%',
                        padding: '0 12px',
                        border: '1.5px solid #86efac',
                        fontWeight: 700
                      }}
                    />
                    <small style={{ color: '#475569', display: 'block', marginTop: 4 }}>
                      डेमो यूज़र एक साथ इतने WhatsApp नंबर (1 से 10) कनेक्ट कर सकेगा।
                    </small>
                  </div>
                )}
              </div>

              {/* Preview Box */}
              <div
                style={{
                  marginTop: 22,
                  padding: '14px 18px',
                  borderRadius: 12,
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 12
                }}
              >
                <div style={{ fontSize: 13, color: '#334155', fontWeight: 600 }}>
                  <strong>यूज़र को मिलने वाला डेमो ({meta.label}):</strong>{' '}
                  {cur.enabled === false ? (
                    <span style={{ color: '#dc2626' }}>डेमो बंद (Disabled)</span>
                  ) : (
                    <span>
                      <b>{cur.planName || 'Demo Plan'}</b> · <b>{cur.hits || 0} Hits</b> ·{' '}
                      <b>{cur.validityMode === 'till_hits' ? 'Till Hit Validity (No Day Expiry)' : `${cur.demoDays || 7} Days`}</b>
                      {activeService === 'whatsapp' ? <> · <b>{cur.devices || 1} Device(s)</b></> : null}
                    </span>
                  )}
                </div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={saving}
                  style={{ height: 38, padding: '0 20px', borderRadius: 9, fontWeight: 700 }}
                >
                  {saving ? 'Saving…' : `💾 Save All Demo Settings`}
                </button>
              </div>
            </>
          )}
        </div>
      </form>
    </section>
  )
}
