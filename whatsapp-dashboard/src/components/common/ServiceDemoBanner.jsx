import React, { useState } from 'react'
import { useAuth } from '../../context/AuthContext'
import { setSavedUser } from '../../services/api'

const SERVICE_META = {
  whatsapp: {
    name: 'WhatsApp Automation',
    icon: '💬',
    color: '#16a34a',
    bg: '#f0fdf4',
    border: '#bbf7d0',
    desc: 'Get full access to bulk messaging, auto-reply bot and WhatsApp Web integration.'
  },
  sms: {
    name: 'Mobile SMS Gateway',
    icon: '📱',
    color: '#0284c7',
    bg: '#f0f9ff',
    border: '#bae6fd',
    desc: 'Connect Android devices as two-way SMS gateway for OTPs and notifications.'
  },
  plan: {
    name: 'Plan API & Lookup',
    icon: '⚡',
    color: '#d97706',
    bg: '#fffbeb',
    border: '#fde68a',
    desc: 'Instant microsecond operator & telecom circle lookup with 100 free test hits.'
  },
  gst: {
    name: 'GST+ Verification',
    icon: '🏛️',
    color: '#7c3aed',
    bg: '#faf5ff',
    border: '#e9d5ff',
    desc: 'Real-time GSTIN search, taxpayer profile and return filing status with trial balance.'
  }
}

export default function ServiceDemoBanner({ service = 'whatsapp', style = {}, onActivated }) {
  const { currentUser, setCurrentUser, isAdmin, notify } = useAuth()
  const [loading, setLoading] = useState(false)

  if (isAdmin || !currentUser) return null

  const normService = String(service).toLowerCase().replace(/[-_]/g, '')
  const sKey = normService === 'mobilesms' ? 'sms' : (normService === 'planapi' ? 'plan' : normService)
  const meta = SERVICE_META[sKey] || SERVICE_META.whatsapp

  // Check if service already has active plan
  const now = Date.now()
  let hasActivePlan = false
  if (sKey === 'whatsapp') {
    hasActivePlan = Boolean(currentUser.planExpiresAt && new Date(currentUser.planExpiresAt).getTime() > now)
  } else if (sKey === 'sms') {
    hasActivePlan = Boolean(currentUser.smsPlanExpiresAt && new Date(currentUser.smsPlanExpiresAt).getTime() > now)
  } else if (sKey === 'plan') {
    hasActivePlan = Boolean(currentUser.planApiExpiresAt && new Date(currentUser.planApiExpiresAt).getTime() > now)
  } else if (sKey === 'gst') {
    hasActivePlan = Boolean(currentUser.gstPlanExpiresAt && new Date(currentUser.gstPlanExpiresAt).getTime() > now)
  }

  const usedDemos = Array.isArray(currentUser.usedDemos) ? currentUser.usedDemos : []
  const ov = currentUser.demoOverrides?.[sKey]
  const planField = sKey === 'sms' ? currentUser.smsPlan : (sKey === 'plan' ? currentUser.planApiPlan : (sKey === 'gst' ? currentUser.gstPlan : currentUser.plan))
  const isDemoUsed = usedDemos.includes(sKey) || Boolean(ov?.isDemo) || Boolean(planField && String(planField).toLowerCase().includes('demo'))

  // If already active or demo already used (at signup or dashboard), never show activation banner again
  if (hasActivePlan || isDemoUsed) return null

  const handleActivateDemo = async () => {
    if (loading) return
    setLoading(true)
    try {
      const res = await fetch('/api/user/activate-demo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${localStorage.getItem('token') || ''}`
        },
        body: JSON.stringify({ service: sKey })
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Demo activation failed.')
      }

      if (data.user) {
        const updated = { ...currentUser, ...data.user }
        setCurrentUser(updated)
        setSavedUser(updated)
      }
      notify(data.message || '🎉 डेमो सफलतापूर्वक एक्टिव हो गया है!')
      if (typeof onActivated === 'function') onActivated(data)
    } catch (err) {
      notify('एरर: ' + (err.message || 'डेमो एक्टिव नहीं हो सका'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="service-demo-banner"
      style={{
        background: meta.bg,
        border: `1.5px solid ${meta.border}`,
        borderRadius: 14,
        padding: '14px 18px',
        marginBottom: 20,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 12,
        boxShadow: '0 2px 10px rgba(0,0,0,0.02)',
        ...style
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 260 }}>
        <div
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: meta.color,
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 22,
            flexShrink: 0,
            boxShadow: `0 4px 12px ${meta.color}40`
          }}
        >
          {meta.icon}
        </div>
        <div>
          <div style={{ fontSize: 14.5, fontWeight: 800, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>{meta.name}</span>
            <span
              style={{
                fontSize: 11,
                background: meta.color,
                color: '#fff',
                padding: '2px 8px',
                borderRadius: 20,
                fontWeight: 700
              }}
            >
              1-Time Free Demo
            </span>
          </div>
          <div style={{ fontSize: 12.5, color: '#475569', marginTop: 2 }}>
            {meta.desc}
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={handleActivateDemo}
        disabled={loading}
        style={{
          background: `linear-gradient(135deg, ${meta.color}, #0f172a)`,
          color: '#ffffff',
          border: 'none',
          borderRadius: 10,
          padding: '10px 20px',
          fontSize: 13.5,
          fontWeight: 700,
          cursor: loading ? 'not-allowed' : 'pointer',
          boxShadow: `0 4px 14px ${meta.color}35`,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          transition: 'all 0.15s ease',
          whiteSpace: 'nowrap'
        }}
      >
        <span>{loading ? '⏳' : '⚡'}</span>
        <span>{loading ? 'एक्टिव हो रहा है...' : 'Active Demo (डेमो लें)'}</span>
      </button>
    </div>
  )
}
