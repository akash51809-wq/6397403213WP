import React, { useState, useRef, useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'

const pageMeta = {
  '/': { title: 'Dashboard', eyebrow: 'WHATSAPP AUTOMATION' },
  '/dashboard': { title: 'Dashboard', eyebrow: 'WHATSAPP AUTOMATION' },
  '/device': { title: 'Device', eyebrow: 'WHATSAPP SESSIONS' },
  '/send': { title: 'Send message', eyebrow: 'DIRECT & BULK MESSAGING' },
  '/groups': { title: 'Group', eyebrow: 'WHATSAPP GROUPS' },
  '/incoming': { title: 'Inbox', eyebrow: 'CONVERSATIONS' },
  '/chat': { title: 'Inbox', eyebrow: 'CONVERSATIONS' },
  '/report': { title: 'Msg Report', eyebrow: 'REPORTS' },
  '/reports': { title: 'Msg Report', eyebrow: 'REPORTS' },
  '/campaigns': { title: 'Campaigns', eyebrow: 'CAMPAIGN CENTER' },
  '/templates': { title: 'Templates', eyebrow: 'MESSAGE LIBRARY' },
  '/contacts': { title: 'Contacts', eyebrow: 'CONTACT MANAGEMENT' },
  '/plans': { title: 'Plans', eyebrow: 'PLANS' },
  '/subscription': { title: 'Subscription & Plans', eyebrow: 'SUBSCRIPTION & WALLET' },
  '/api': { title: 'API Docs', eyebrow: 'DEVELOPER' },
  '/api-docs': { title: 'API Docs', eyebrow: 'DEVELOPER' },
  '/settings': { title: 'Settings', eyebrow: 'SETTINGS' },
  '/admin/settings': { title: 'Settings', eyebrow: 'SUPER ADMIN' },
  '/admin': { title: 'Dashboard', eyebrow: 'SUPER ADMIN' },
  '/admin/users': { title: 'User Management', eyebrow: 'SUPER ADMIN' },
  '/admin/user-management': { title: 'User Management', eyebrow: 'SUPER ADMIN' },
  '/users': { title: 'User Management', eyebrow: 'SUPER ADMIN' },
  '/admin/plans': { title: 'Plan Management', eyebrow: 'SUPER ADMIN' },
  '/admin/demo-plan': { title: 'Manage Demo Plan', eyebrow: 'SUPER ADMIN' },
  '/payment/daybook': { title: 'Purchase Requests', eyebrow: 'SUPER ADMIN' },
  '/sms': { title: 'SMS Dashboard', eyebrow: 'MOBILE SMS GATEWAY' },
  '/sms/dashboard': { title: 'SMS Dashboard', eyebrow: 'MOBILE SMS GATEWAY' },
  '/sms/devices': { title: 'Connected Devices', eyebrow: 'ANDROID GATEWAY' },
  '/sms/send': { title: 'Send SMS', eyebrow: 'OUTBOX & CAMPAIGN' },
  '/sms/inbox': { title: 'SMS Inbox', eyebrow: 'INCOMING MESSAGES' },
  '/sms/webhook': { title: 'Webhook Settings', eyebrow: 'API INTEGRATION' },
  '/sms/reports': { title: 'Delivery Reports', eyebrow: 'DELIVERY LOGS' },
  '/sms/api-docs': { title: 'SMS API Docs', eyebrow: 'MOBILE SMS GATEWAY' },
  '/sms/settings': { title: 'SMS Settings', eyebrow: 'AUTO DATA RETENTION' },
  '/services/mobile-sms': { title: 'Mobile SMS', eyebrow: 'SMS GATEWAY' },
  '/mobile-sms': { title: 'Mobile SMS', eyebrow: 'SMS GATEWAY' },
  '/plans': { title: 'Plan API Dashboard', eyebrow: 'TELECOM ENGINE' },
  '/plans/dashboard': { title: 'Plan API Dashboard', eyebrow: 'TELECOM ENGINE' },
  '/plans/lookup': { title: 'Operator Lookup', eyebrow: 'SERIES ENGINE' },
  '/plans/browse': { title: 'Browse Plans', eyebrow: 'TARIFF & OFFERS' },
  '/plans/roffer': { title: 'R-Offer Check', eyebrow: 'BEST OFFERS' },
  '/plans/dth': { title: 'DTH Customer Info', eyebrow: 'DTH VERIFICATION' },
  '/plans/recharge-status': { title: 'Last Recharge Status', eyebrow: 'RECHARGE HISTORY' },
  '/plans/api-docs': { title: 'Plan API Docs', eyebrow: 'DEVELOPER API' },
  '/plans/pricing': { title: 'Buy API Hits', eyebrow: 'PRICING & HITS' },
  '/services/plan-api': { title: 'Plan API', eyebrow: 'RECHARGE & PLANS' },
  '/plan-api': { title: 'Plan API', eyebrow: 'RECHARGE & PLANS' },
  '/gst': { title: 'GST Dashboard', eyebrow: 'GST PORTAL' },
  '/gst/dashboard': { title: 'GST Dashboard', eyebrow: 'GST PORTAL' },
  '/gst/search': { title: 'Taxpayer Search', eyebrow: 'GSTIN LOOKUP' },
  '/gst/filings': { title: 'Return Filings', eyebrow: 'GSTR-1 & GSTR-3B' },
  '/gst/api-docs': { title: 'GST API Docs', eyebrow: 'DEVELOPER API' },
  '/services/gst-api': { title: 'GST Portal', eyebrow: 'TAX & VERIFICATION' },
  '/gst-api': { title: 'GST Portal', eyebrow: 'TAX & VERIFICATION' },
  '/robotics': { title: 'Dashboard', eyebrow: 'ROBOTICS SUITE' },
  '/robotics/dashboard': { title: 'Dashboard', eyebrow: 'ROBOTICS SUITE' },
  '/robotics/lapu/add': { title: 'ADD LAPU', eyebrow: 'ROBOTICS · LAPU' },
  '/robotics/lapu/list': { title: 'LAPU LIST', eyebrow: 'ROBOTICS · LAPU' },
  '/robotics/lapu/bulk-add': { title: 'ADD LAPU IN BULK', eyebrow: 'ROBOTICS · LAPU' },
  '/robotics/lapu/bulk-modify': { title: 'BULK MODIFY', eyebrow: 'ROBOTICS · LAPU' },
  '/robotics/lapu/party-list': { title: 'PARTY LIST', eyebrow: 'ROBOTICS · LAPU' },
  '/robotics/lapu/add-party': { title: 'ADD PARTY', eyebrow: 'ROBOTICS · LAPU' },
  '/robotics/report/recharge': { title: 'RECHARGE REPORT', eyebrow: 'ROBOTICS · REPORT' },
  '/robotics/report/live-recharge': { title: 'LIVE RECHARGE REPORT', eyebrow: 'ROBOTICS · REPORT' },
  '/robotics/report/pending': { title: 'PENDING REPORT', eyebrow: 'ROBOTICS · REPORT' },
  '/robotics/report/w2r': { title: 'W2R REPORT', eyebrow: 'ROBOTICS · REPORT' },
  '/robotics/report/purchase': { title: 'PURCHASE REPORT', eyebrow: 'ROBOTICS · REPORT' },
  '/robotics/account/daybook': { title: 'DAYBOOK', eyebrow: 'ROBOTICS · ACCOUNTS' },
  '/robotics/account/sales-report': { title: 'SALES REPORT', eyebrow: 'ROBOTICS · ACCOUNTS' },
  '/robotics/plans/operator-plan': { title: 'OPERATOR PLAN', eyebrow: 'ROBOTICS · PLANS' },
  '/robotics/plans/active-plan': { title: 'ACTIVE PLAN', eyebrow: 'ROBOTICS · PLANS' },
  '/robotics/plans/purchase-report': { title: 'PLAN PURCHASE REPORT', eyebrow: 'ROBOTICS · PLANS' },
  '/robotics/setting/api-document': { title: 'API DOCUMENT', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/add-ip': { title: 'ADD IP', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/change-password': { title: 'CHANGE PASSWORD', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/auto-password-change': { title: 'AUTO PASSWORD CHANGE ON/OFF', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/id-toggle': { title: 'USERID / MOB NO / CUST ID ON-OFF', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/language': { title: 'LANGUAGE', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/login-history': { title: 'LOGIN HISTORY', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/lapu-settings': { title: 'LAPU SETTINGS', eyebrow: 'ROBOTICS · SETTINGS' },
  '/robotics/setting/add-callback': { title: 'ADD CALLBACK', eyebrow: 'ROBOTICS · SETTINGS' },
  '/voice': { title: 'Voice Call Dashboard', eyebrow: 'VOICE CALL GATEWAY' },
  '/voice/dashboard': { title: 'Voice Call Dashboard', eyebrow: 'VOICE CALL GATEWAY' },
  '/voice/devices': { title: 'My Device', eyebrow: 'VOICE CALL · DEVICES' },
  '/voice/campaigns': { title: 'Voice Campaign', eyebrow: 'VOICE CALL · CAMPAIGNS' },
  '/voice/reports': { title: 'Call Reports', eyebrow: 'VOICE CALL · REPORTS' },
  '/voice/settings': { title: 'Settings', eyebrow: 'VOICE CALL · SETTINGS' },
  '/voice/api-docs': { title: 'API Document', eyebrow: 'VOICE CALL · API DOCS' }
}

const servicesList = [
  { id: 'whatsapp', name: 'WhatsApp', path: '/dashboard', icon: '💬', badge: 'Active', desc: 'WhatsApp Automation' },
  { id: 'mobile-sms', name: 'Mobile SMS', path: '/sms/dashboard', icon: '📱', badge: 'New', desc: 'SMS & OTP Service' },
  { id: 'voice', name: 'VOICE CALL', path: '/voice/dashboard', icon: '📞', badge: 'New', desc: 'Auto Voice & Call Campaigns' },
  { id: 'plan-api', name: 'Plan API', path: '/plans/dashboard', icon: '⚡', badge: 'New', desc: 'Recharge & Plans' },
  { id: 'gst', name: 'GST', path: '/gst/dashboard', icon: '🏛️', badge: 'New', desc: 'Taxpayer & Return Filings' },
  { id: 'robotics', name: 'Robotics', path: '/robotics/dashboard', icon: '🤖', badge: 'New', desc: 'Lapu, Recharge & Accounts' }
]

export function Navbar() {
  const {
    currentUser,
    setCurrentUser,
    isAdmin,
    status,
    loadStatus,
    loadQr,
    notify,
    logout,
    sidebarOpen,
    setSidebarOpen,
    planInfo
  } = useAuth()

  const location = useLocation()
  const navigate = useNavigate()
  const meta = pageMeta[location.pathname] || { title: 'Dashboard', eyebrow: 'WHATSAPP AUTOMATION' }

  const [serviceMenuOpen, setServiceMenuOpen] = useState(false)
  const [activatingDemo, setActivatingDemo] = useState(false)
  const serviceMenuRef = useRef(null)

  const isSmsActive = location.pathname.startsWith('/sms') || location.pathname.startsWith('/services/mobile-sms')
  const isPlanApiActive = location.pathname.startsWith('/plans') || location.pathname.startsWith('/services/plan-api') || location.pathname === '/plan-api'
  const isGstActive = location.pathname.startsWith('/gst') || location.pathname.startsWith('/services/gst')
  const isRoboticsActive = location.pathname.startsWith('/robotics') || location.pathname.startsWith('/services/robotics')
  const isVoiceActive = location.pathname.startsWith('/voice') || location.pathname.startsWith('/services/voice')

  // Determine active service from current route
  let activeService = servicesList[0] // Default WhatsApp
  if (isSmsActive) {
    activeService = servicesList[1]
  } else if (isVoiceActive) {
    activeService = servicesList[2]
  } else if (isPlanApiActive) {
    activeService = servicesList[3]
  } else if (isGstActive) {
    activeService = servicesList[4]
  } else if (isRoboticsActive) {
    activeService = servicesList[5]
  }

  const activeServiceKey = activeService.id === 'mobile-sms' ? 'sms' : (activeService.id === 'plan-api' ? 'plan' : activeService.id)

  // Check if active service has an active plan
  const now = Date.now()
  let hasServicePlan = false
  if (activeServiceKey === 'whatsapp') {
    hasServicePlan = Boolean(currentUser?.planExpiresAt && new Date(currentUser.planExpiresAt).getTime() > now)
  } else if (activeServiceKey === 'sms') {
    hasServicePlan = Boolean(currentUser?.smsPlanExpiresAt && new Date(currentUser.smsPlanExpiresAt).getTime() > now)
  } else if (activeServiceKey === 'plan') {
    hasServicePlan = Boolean(currentUser?.planApiExpiresAt && new Date(currentUser.planApiExpiresAt).getTime() > now)
  } else if (activeServiceKey === 'gst') {
    hasServicePlan = Boolean(currentUser?.gstPlanExpiresAt && new Date(currentUser.gstPlanExpiresAt).getTime() > now)
  } else if (activeServiceKey === 'robotics' || activeServiceKey === 'voice') {
    hasServicePlan = true
  }

  const usedDemos = Array.isArray(currentUser?.usedDemos) ? currentUser.usedDemos : []
  const activeOv = currentUser?.demoOverrides?.[activeServiceKey]
  const activePlanName = activeServiceKey === 'sms' ? currentUser?.smsPlan : (activeServiceKey === 'plan' ? currentUser?.planApiPlan : (activeServiceKey === 'gst' ? currentUser?.gstPlan : currentUser?.plan))
  const alreadyClaimedDemo = usedDemos.includes(activeServiceKey) || Boolean(activeOv?.isDemo) || Boolean(activePlanName && String(activePlanName).toLowerCase().includes('demo'))
  const canActivateDemo = !isAdmin && activeServiceKey !== 'robotics' && !hasServicePlan && !alreadyClaimedDemo

  const handleActivateServiceDemo = async () => {
    if (activatingDemo) return
    setActivatingDemo(true)
    try {
      const res = await fetch('/api/user/activate-demo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${localStorage.getItem('token') || ''}`
        },
        body: JSON.stringify({ service: activeServiceKey })
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Demo activation failed.')
      }
      if (data.user && setCurrentUser) {
        const updated = { ...currentUser, ...data.user }
        setCurrentUser(updated)
        try { localStorage.setItem('wa_user', JSON.stringify(updated)) } catch {}
      }
      notify(data.message || `🎉 ${activeService.name} का फ्री डेमो सफलतापूर्वक एक्टिवेट हो गया है!`)
    } catch (err) {
      notify('एरर: ' + (err.message || 'डेमो एक्टिव नहीं हो सका'))
    } finally {
      setActivatingDemo(false)
    }
  }

  // Close dropdown on outside click
  useEffect(() => {
    function handleClickOutside(event) {
      if (serviceMenuRef.current && !serviceMenuRef.current.contains(event.target)) {
        setServiceMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  const username = currentUser?.name || currentUser?.username || (isAdmin ? 'Admin' : 'User')
  const displayMobile = currentUser?.mobile || currentUser?.username || username
  const roleLabel = isAdmin ? 'Super Admin' : (currentUser?.plan || 'Standard Plan')
  const displayPlan = planInfo?.planName || currentUser?.plan || roleLabel
  const initials = (currentUser?.name || currentUser?.username || (isAdmin ? 'AD' : 'WA')).replace(/[^a-zA-Z]/g, '').slice(0, 2).toUpperCase() || (isAdmin ? 'AD' : 'WA')

  return (
    <header className="topbar">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <button 
          type="button"
          className="icon-btn mobile-menu-btn" 
          onClick={() => setSidebarOpen(!sidebarOpen)}
          aria-label="Toggle mobile menu"
        >
          ☰
        </button>
        <div className="topbar-title">
          <small>{meta.eyebrow}</small>
          <strong>{meta.title}</strong>
        </div>
      </div>

      <div className="top-actions">
        {/* Service Switcher Dropdown (WhatsApp, Mobile SMS, Plan API, GST API) */}
        <div className="service-dropdown-wrapper" ref={serviceMenuRef}>
          <button
            type="button"
            className={`service-select-btn ${isSmsActive ? 'service-sms-btn' : ''} ${isGstActive ? 'service-gst-btn' : ''} ${isRoboticsActive ? 'service-robotics-btn' : ''}`}
            onClick={() => setServiceMenuOpen(!serviceMenuOpen)}
            title="Switch Service"
            aria-expanded={serviceMenuOpen}
            aria-haspopup="true"
          >
            <span className="service-btn-icon">{activeService.icon}</span>
            <div className="service-btn-text">
              <small>ACTIVE SERVICE</small>
              <strong>{activeService.name}</strong>
            </div>
            <span className={`service-chevron ${serviceMenuOpen ? 'open' : ''}`}>▾</span>
          </button>

          {serviceMenuOpen && (
            <div className="service-dropdown-menu">
              <div className="service-dropdown-header">
                <span>SELECT SERVICE</span>
                <small>{servicesList.length} Services</small>
              </div>
              <div className="service-dropdown-list">
                {servicesList.map(item => {
                  const isSelected = activeService.id === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`service-menu-item ${isSelected ? 'active' : ''}`}
                      onClick={() => {
                        setServiceMenuOpen(false)
                        navigate(item.path)
                      }}
                    >
                      <span className="service-item-icon">{item.icon}</span>
                      <div className="service-item-info">
                        <div className="service-item-name">
                          <strong>{item.name}</strong>
                          <span className={`service-tag ${item.badge.toLowerCase()}`}>{item.badge}</span>
                        </div>
                        <small>{item.desc}</small>
                      </div>
                      {isSelected && <span className="service-check">✓</span>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {/* 1-Time Active Demo Button (Visible when user hasn't claimed demo for this service) */}
        {canActivateDemo && (
          <button
            type="button"
            className="active-demo-nav-btn"
            onClick={handleActivateServiceDemo}
            disabled={activatingDemo}
            title={`Click to activate 1-time free demo for ${activeService.name}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              background: 'linear-gradient(135deg, #f59e0b, #d97706)',
              border: '1.5px solid #fbbf24',
              color: '#ffffff',
              borderRadius: 20,
              padding: '6px 14px',
              fontWeight: 800,
              fontSize: 12.5,
              cursor: activatingDemo ? 'not-allowed' : 'pointer',
              boxShadow: '0 2px 12px rgba(245, 158, 11, 0.4)',
              transition: 'all 0.2s ease',
              whiteSpace: 'nowrap'
            }}
          >
            <span>{activatingDemo ? '⏳' : '⚡'}</span>
            <span>{activatingDemo ? 'एक्टिव हो रहा है...' : 'Active Demo (डेमो लें)'}</span>
          </button>
        )}

        {/* User Wallet Balance Pill (Hidden for Admin) */}
        {!isAdmin && (
          <button
            type="button"
            className="wallet-pill-btn"
            title="User Wallet Balance (Click to Top-up / Manage Plans)"
            onClick={() => navigate('/subscription')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              background: 'rgba(16, 185, 129, 0.12)',
              border: '1px solid rgba(16, 185, 129, 0.35)',
              color: '#10b981',
              borderRadius: 20,
              padding: '6px 14px',
              fontWeight: 700,
              fontSize: 13,
              cursor: 'pointer',
              transition: 'all 0.2s',
              boxShadow: '0 1px 3px rgba(0,0,0,0.05)'
            }}
          >
            <span style={{ fontSize: 15 }}>👛</span>
            <span>₹{(Number(currentUser?.walletBalance || 0)).toFixed(2)}</span>
          </button>
        )}

        {/* User Profile Card (Shows Mobile / Username & Plan) - Admin has no plan link */}
        <div 
          className="user" 
          title={isAdmin ? `Super Admin: ${displayMobile}` : `User ID: ${displayMobile} · Plan: ${displayPlan} (Click to view Subscription & Plans)`}
          onClick={() => {
            if (!isAdmin) {
              navigate('/subscription')
            }
          }}
          style={{ cursor: isAdmin ? 'default' : 'pointer' }}
        >
          {status?.profilePicUrl ? (
            <img 
              src={status.profilePicUrl} 
              alt="Avatar" 
              className="avatar" 
              style={{ objectFit: 'cover', borderRadius: '50%', width: 34, height: 34, border: '2px solid #10b981' }} 
            />
          ) : (
            <span className="avatar">{initials}</span>
          )}
          <div>
            <strong>{displayMobile}</strong>
            <small>{isAdmin ? 'Super Admin' : displayPlan}</small>
          </div>
        </div>

        {/* Logout Button */}
        <button 
          type="button"
          className="icon-btn" 
          title="Logout" 
          onClick={() => {
            if (window.confirm('क्या आप लॉगआउट करना चाहते हैं?')) {
              logout()
            }
          }}
          style={{ color: '#e85b63' }}
          aria-label="Logout"
        >
          ⇥
        </button>
      </div>
    </header>
  )
}

export default Navbar
