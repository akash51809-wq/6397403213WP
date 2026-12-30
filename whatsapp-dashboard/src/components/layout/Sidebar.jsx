import React, { useState, useEffect } from 'react'
import { NavLink, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import api from '../../services/api'

const ROBOTICS_MENU_GROUPS = [
  {
    key: 'lapu',
    icon: '🔌',
    label: 'Lapu',
    prefix: '/robotics/lapu',
    items: [
      { to: '/robotics/lapu/add', icon: '➕', label: 'ADD LAPU' },
      { to: '/robotics/lapu/list', icon: '📋', label: 'LAPU LIST' },
      { to: '/robotics/lapu/bulk-add', icon: '📦', label: 'ADD LAPU IN BULK' },
      { to: '/robotics/lapu/bulk-modify', icon: '✏️', label: 'BULK MODIFY' },
      { to: '/robotics/lapu/party-list', icon: '👥', label: 'PARTY LIST' },
      { to: '/robotics/lapu/add-party', icon: '🧑', label: 'ADD PARTY' }
    ]
  },
  {
    key: 'report',
    icon: '📊',
    label: 'Report',
    prefix: '/robotics/report',
    items: [
      { to: '/robotics/report/recharge', icon: '📄', label: 'RECHARGE REPORT' },
      { to: '/robotics/report/live-recharge', icon: '⚡', label: 'LIVE RECHARGE REPORT' },
      { to: '/robotics/report/pending', icon: '⏳', label: 'PENDING REPORT' },
      { to: '/robotics/report/w2r', icon: '🔁', label: 'W2R REPORT' },
      { to: '/robotics/report/purchase', icon: '🧾', label: 'PURCHASE REPORT' }
    ]
  },
  {
    key: 'account',
    icon: '💼',
    label: 'Account',
    prefix: '/robotics/account',
    items: [
      { to: '/robotics/account/daybook', icon: '📒', label: 'DAYBOOK' },
      { to: '/robotics/account/sales-report', icon: '📈', label: 'SALES REPORT' }
    ]
  },
  {
    key: 'plans',
    icon: '🏷️',
    label: 'Plans',
    prefix: '/robotics/plans',
    items: [
      { to: '/robotics/plans/operator-plan', icon: '📑', label: 'OPERATOR PLAN' },
      { to: '/robotics/plans/active-plan', icon: '✅', label: 'ACTIVE PLAN' },
      { to: '/robotics/plans/purchase-report', icon: '💳', label: 'PLAN PURCHASE REPORT' }
    ]
  },
  {
    key: 'setting',
    icon: '⚙',
    label: 'Setting',
    prefix: '/robotics/setting',
    items: [
      { to: '/robotics/setting/api-document', icon: '🔑', label: 'API DOCUMENT' },
      { to: '/robotics/setting/add-ip', icon: '🌐', label: 'ADD IP' },
      { to: '/robotics/setting/change-password', icon: '🔒', label: 'CHANGE PASSWORD' },
      { to: '/robotics/setting/auto-password-change', icon: '🔄', label: 'AUTO PASSWORD CHANGE ON/OFF' },
      { to: '/robotics/setting/id-toggle', icon: '🪪', label: 'USERID/MOB NO/CUST ID ON-OFF' },
      { to: '/robotics/setting/language', icon: '🗣️', label: 'LANGUAGE' },
      { to: '/robotics/setting/login-history', icon: '🕒', label: 'LOGIN HISTORY' },
      { to: '/robotics/setting/lapu-settings', icon: '🛠️', label: 'LAPU SETTINGS' },
      { to: '/robotics/setting/add-callback', icon: '🔗', label: 'ADD CALLBACK' }
    ]
  }
]

export const Sidebar = React.memo(function Sidebar() {
  const {
    currentUser,
    isAdmin,
    setSidebarOpen,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    companySettings
  } = useAuth()

  const location = useLocation()
  const isReportsActive = location.pathname.startsWith('/report') || location.pathname === '/msg-report'
  const isSmsActive = location.pathname.startsWith('/sms') || location.pathname.startsWith('/services/mobile-sms')
  const isPlanApiActive = location.pathname.startsWith('/plans') || location.pathname.startsWith('/services/plan-api') || location.pathname === '/plan-api'
  const isGstActive = location.pathname.startsWith('/gst') || location.pathname.startsWith('/services/gst')
  const isRoboticsActive = location.pathname.startsWith('/robotics') || location.pathname.startsWith('/services/robotics')
  const isVoiceActive = location.pathname.startsWith('/voice') || location.pathname.startsWith('/services/voice')
  const closeMobile = () => setSidebarOpen(false)

  const [openRoboticsGroup, setOpenRoboticsGroup] = useState('')

  useEffect(() => {
    if (!isRoboticsActive) return
    const matched = ROBOTICS_MENU_GROUPS.find(g => location.pathname.startsWith(g.prefix))
    if (matched) {
      setOpenRoboticsGroup(matched.key)
    }
  }, [isRoboticsActive, location.pathname])

  const [smsStats, setSmsStats] = useState({ activeDevicesCount: 0, totalSms: 0 })
  const [planStats, setPlanStats] = useState({ remainingHits: 100 })

  useEffect(() => {
    if (!isSmsActive) return
    let mounted = true
    const fetchSmsStatus = async () => {
      try {
        const res = await fetch('/api/sms/status')
        const data = await res.json()
        if (mounted && data.success) {
          setSmsStats(data.data)
        }
      } catch (e) {}
    }
    fetchSmsStatus()
    const timer = setInterval(fetchSmsStatus, 15000)
    return () => { mounted = false; clearInterval(timer) }
  }, [isSmsActive])

  useEffect(() => {
    if (!isPlanApiActive) return
    let mounted = true
    const fetchPlanStatus = async () => {
      try {
        const data = await api('/api/plans/user/stats')
        if (mounted && data.success && data.stats) {
          setPlanStats(data.stats)
        }
      } catch (e) {}
    }
    fetchPlanStatus()
    const timer = setInterval(fetchPlanStatus, 20000)
    return () => { mounted = false; clearInterval(timer) }
  }, [isPlanApiActive])

  return (
    <aside className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''}`}>
      {/* Collapse Toggle Button */}
      <button 
        type="button" 
        className="sidebar-collapse-btn" 
        onClick={toggleSidebarCollapsed} 
        title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        aria-label="Toggle sidebar collapse"
      >
        {sidebarCollapsed ? '›' : '‹'}
      </button>

      {/* Brand Header - Logo Only */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', padding: '10px 12px', boxSizing: 'border-box', overflow: 'hidden' }}>
        <NavLink 
          to={isSmsActive ? "/sms/dashboard" : isVoiceActive ? "/voice/dashboard" : isPlanApiActive ? "/plans/dashboard" : isGstActive ? "/gst/dashboard" : isRoboticsActive ? "/robotics/dashboard" : "/dashboard"} 
          onClick={closeMobile} 
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', overflow: 'hidden' }}
          title={companySettings?.companyName || "Easy Recharge Solution"}
        >
          <img
            src={companySettings?.logoUrl || "/logo.png"}
            alt={companySettings?.companyName || "Logo"}
            onError={(e) => {
              if (e.target.src !== '/logo.png') {
                e.target.src = '/logo.png'
              }
            }}
            style={{ 
              maxHeight: 76,
              width: '100%',
              height: 'auto',
              maxWidth: '100%', 
              objectFit: 'contain', 
              display: 'block', 
              margin: '0 auto' 
            }}
          />
        </NavLink>
        <button 
          type="button" 
          className="mobile-close-btn" 
          onClick={closeMobile} 
          aria-label="Close sidebar"
          title="Close sidebar"
        >
          ×
        </button>
      </div>

      {/* Navigation */}
      <nav className="nav">
        {isSmsActive ? (
          /* =========================================================
             MOBILE SMS GATEWAY NAVIGATION (6 FOCUSED MENUS)
             ========================================================= */
          <>
            <NavLink 
              to="/sms/dashboard" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="SMS Dashboard"
            >
              <span>⌂</span><b>Dashboard</b>
            </NavLink>

            <NavLink 
              to="/sms/devices" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Connected Devices"
            >
              <span>📱</span><b>Connected Devices</b>
              {smsStats?.activeDevicesCount > 0 && (
                <span 
                  className="side-badge" 
                  style={{ 
                    marginLeft: 'auto', 
                    background: '#0284c7', 
                    color: '#fff', 
                    padding: '2px 8px', 
                    borderRadius: 10, 
                    fontSize: 10,
                    fontWeight: 800
                  }}
                >
                  {smsStats.activeDevicesCount}
                </span>
              )}
            </NavLink>

            <NavLink 
              to="/sms/send" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Send SMS"
            >
              <span>↗</span><b>Send SMS</b>
            </NavLink>

            <NavLink 
              to="/sms/inbox" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="SMS Inbox"
            >
              <span>📥</span><b>SMS Inbox</b>
            </NavLink>

            <NavLink 
              to="/sms/webhook" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Webhook Settings"
            >
              <span>⚡</span><b>Webhook Settings</b>
            </NavLink>

            <NavLink 
              to="/sms/reports" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Send Msg Report"
            >
              <span>▥</span><b>Send Msg Report</b>
            </NavLink>

            <NavLink 
              to="/sms/api-docs" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="SMS API Docs"
            >
              <span>🔑</span><b>SMS API Docs</b>
            </NavLink>

            <NavLink 
              to="/sms/settings" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="SMS Settings"
            >
              <span>⚙️</span><b>Settings</b>
            </NavLink>
          </>
        ) : isPlanApiActive ? (
          /* =========================================================
             PLAN API NAVIGATION (8 FOCUSED MENUS)
             ========================================================= */
          <>
            <NavLink 
              to="/plans/dashboard" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Plan API Dashboard"
            >
              <span>⌂</span><b>Dashboard</b>
            </NavLink>

            <NavLink 
              to="/plans/lookup" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Operator Lookup"
            >
              <span>🔍</span><b>Operator Lookup</b>
            </NavLink>

            <NavLink 
              to="/plans/browse" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Browse Plans"
            >
              <span>📋</span><b>Browse Plans</b>
            </NavLink>

            <NavLink 
              to="/plans/roffer" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Customer R-Offer"
            >
              <span>🎁</span><b>Customer R-Offer</b>
            </NavLink>

            <NavLink 
              to="/plans/dth" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="DTH Customer Info"
            >
              <span>📺</span><b>DTH Info</b>
            </NavLink>

            <NavLink 
              to="/plans/recharge-status" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Last Recharge Check"
            >
              <span>⚡</span><b>Last Recharge</b>
            </NavLink>

            <NavLink 
              to="/plans/api-docs" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Plan API Docs"
            >
              <span>🔑</span><b>API Documents</b>
            </NavLink>

            <NavLink 
              to="/subscription?service=plan" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Buy API Hits"
            >
              <span>💎</span><b>Buy API Hits</b>
            </NavLink>
          </>
        ) : isGstActive ? (
          /* =========================================================
             GST PORTAL NAVIGATION (3 FOCUSED USER MENUS)
             ========================================================= */
          <>
            <NavLink 
              to="/gst/dashboard" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="GST Dashboard"
            >
              <span>⌂</span><b>Dashboard</b>
            </NavLink>

            <NavLink 
              to="/gst/search" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Taxpayer Search"
            >
              <span>🔍</span><b>Taxpayer Search</b>
            </NavLink>

            <NavLink 
              to="/gst/api-docs" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="GST API Docs"
            >
              <span>🔑</span><b>GST API Docs</b>
            </NavLink>
          </>
        ) : isRoboticsActive ? (
          /* =========================================================
             ROBOTICS NAVIGATION (DASHBOARD + 5 EXPANDABLE SUBMENUS)
             ========================================================= */
          <>
            <NavLink 
              to="/robotics/dashboard" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Dashboard"
            >
              <span>⌂</span><b>Dashboard</b>
            </NavLink>

            {ROBOTICS_MENU_GROUPS.map(group => {
              const isOpen = openRoboticsGroup === group.key
              return (
                <div key={group.key} className={`nav-group ${isOpen ? 'is-open' : ''}`}>
                  <div
                    role="button"
                    tabIndex={0}
                    className="nav-parent"
                    onClick={() => setOpenRoboticsGroup(prev => prev === group.key ? '' : group.key)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setOpenRoboticsGroup(prev => prev === group.key ? '' : group.key)
                      }
                    }}
                    data-title={group.label}
                  >
                    <span>{group.icon}</span>
                    <b>{group.label}</b>
                    <i className="nav-caret">▾</i>
                  </div>

                  <div className="nav-submenu">
                    {group.items.map(sub => (
                      <NavLink
                        key={sub.to}
                        to={sub.to}
                        className={({ isActive }) => (isActive ? 'active' : '')}
                        onClick={closeMobile}
                        data-title={sub.label}
                      >
                        <span>{sub.icon}</span>
                        <b>{sub.label}</b>
                      </NavLink>
                    ))}
                  </div>
                </div>
              )
            })}
          </>
        ) : isVoiceActive ? (
          /* =========================================================
             VOICE CALL GATEWAY NAVIGATION
             ========================================================= */
          <>
            <NavLink to="/voice/dashboard" className={({ isActive }) => (isActive ? 'active' : '')} onClick={closeMobile} data-title="Dashboard">
              <span>⌂</span><b>Dashboard</b>
            </NavLink>
            <NavLink to="/voice/devices" className={({ isActive }) => (isActive ? 'active' : '')} onClick={closeMobile} data-title="My Device">
              <span>📱</span><b>My Device</b>
            </NavLink>
            <NavLink to="/voice/campaigns" className={({ isActive }) => (isActive ? 'active' : '')} onClick={closeMobile} data-title="Voice Campaign">
              <span>📢</span><b>Voice Campaign</b>
            </NavLink>
            <NavLink to="/voice/reports" className={({ isActive }) => (isActive ? 'active' : '')} onClick={closeMobile} data-title="Call Reports">
              <span>📊</span><b>Call Reports</b>
            </NavLink>
            <NavLink to="/voice/settings" className={({ isActive }) => (isActive ? 'active' : '')} onClick={closeMobile} data-title="Settings">
              <span>⚙</span><b>Settings</b>
            </NavLink>
            <NavLink to="/voice/api-docs" className={({ isActive }) => (isActive ? 'active' : '')} onClick={closeMobile} data-title="API Document">
              <span>🔑</span><b>API Document</b>
            </NavLink>
          </>
        ) : (
          /* =========================================================
             WHATSAPP & ADMIN NAVIGATION
             ========================================================= */
          <>
            <NavLink 
              to="/dashboard" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Dashboard"
            >
              <span>⌂</span><b>Dashboard</b>
            </NavLink>

            <NavLink 
              to="/device" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="WhatsApp Device"
            >
              <span>▣</span><b>WhatsApp Device</b>
            </NavLink>

            <NavLink 
              to="/send" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Send message"
            >
              <span>↗</span><b>Send message</b>
            </NavLink>

            <NavLink 
              to="/incoming" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Inbox"
            >
              <span>▤</span><b>Inbox</b>
            </NavLink>

            <NavLink 
              to="/groups" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Group"
            >
              <span>▦</span><b>Group</b>
            </NavLink>

            {/* Direct Msg Report Nav Item */}
            <NavLink 
              to="/report" 
              className={({ isActive }) => (isActive || isReportsActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Msg Report"
            >
              <span>▥</span><b>Msg Report</b>
            </NavLink>

            <NavLink 
              to="/templates" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Templates"
            >
              <span>▧</span><b>Templates</b>
            </NavLink>

            <NavLink 
              to="/contacts" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Contacts"
            >
              <span>♙</span><b>Contacts</b>
            </NavLink>

            <NavLink 
              to="/settings" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="Settings"
            >
              <span>⚙</span><b>Settings</b>
            </NavLink>

            <NavLink 
              to="/api" 
              className={({ isActive }) => (isActive ? 'active' : '')} 
              onClick={closeMobile}
              data-title="API Docs"
            >
              <span>⌘</span><b>API Docs</b>
            </NavLink>

            {isAdmin && (
              <>
                <div className="nav-section-title">
                  <span>ADMINISTRATION</span>
                  <hr className="nav-section-divider" />
                </div>
                <NavLink 
                  to="/admin/users" 
                  className={({ isActive }) => (isActive ? 'active' : '')} 
                  onClick={closeMobile}
                  data-title="User Management"
                >
                  <span>👥</span><b>User Management</b>
                </NavLink>
                <NavLink 
                  to="/admin/plans" 
                  className={({ isActive }) => (isActive ? 'active' : '')} 
                  onClick={closeMobile}
                  data-title="Plan Management"
                >
                  <span>🏷️</span><b>Plan Management</b>
                </NavLink>
                <NavLink 
                  to="/admin/demo-plan" 
                  className={({ isActive }) => (isActive ? 'active' : '')} 
                  onClick={closeMobile}
                  data-title="Manage Demo Plan"
                >
                  <span>🎁</span><b>Manage Demo Plan</b>
                </NavLink>
                <NavLink 
                  to="/payment/daybook" 
                  className={({ isActive }) => (isActive ? 'active' : '')} 
                  onClick={closeMobile}
                  data-title="Purchase Requests"
                >
                  <span>💳</span><b>Purchase Requests</b>
                </NavLink>
              </>
            )}
          </>
        )}
      </nav>
    </aside>
  )
})

export default Sidebar
