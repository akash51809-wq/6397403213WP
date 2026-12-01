import { useState, useEffect, useCallback, useMemo } from 'react'
import * as XLSX from 'xlsx'
import { api } from '../../services/api'
import { useAuth } from '../../context/AuthContext'

export default function UsersPage({ notify: propNotify }) {
  const { notify: authNotify } = useAuth()
  const notify = propNotify || authNotify

  const [users, setUsers] = useState([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [waFilter, setWaFilter] = useState('all')
  const [editingUser, setEditingUser] = useState(null)
  const [editForm, setEditForm] = useState({ 
    name: '', 
    mobile: '', 
    plan: 'Standard', 
    smsPlan: '',
    planApiPlan: '',
    planApiHits: 0,
    gstPlan: '',
    walletBalance: 0,
    role: 'user', 
    status: 'active' 
  })
  const [savingEdit, setSavingEdit] = useState(false)
  const [managingDemoUser, setManagingDemoUser] = useState(null)
  const [userDemoForm, setUserDemoForm] = useState(null)
  const [demoTab, setDemoTab] = useState('whatsapp')
  const [loadingDemoModal, setLoadingDemoModal] = useState(false)
  const [savingUserDemo, setSavingUserDemo] = useState(false)
  const [actionLoading, setActionLoading] = useState('')
  const [sentNotice, setSentNotice] = useState(null)

  const getServiceStatus = (planName, expiresAt) => {
    if (!planName) return { label: 'NO PLAN', type: 'none', color: '#64748b', bg: '#f1f5f9' }
    const now = Date.now()
    const expTime = expiresAt ? new Date(expiresAt).getTime() : 0
    if (expiresAt && expTime < now) {
      return { label: 'EXPIRED', type: 'expired', color: '#dc2626', bg: '#fee2e2' }
    }
    const isDemo = String(planName).toLowerCase().includes('demo')
    if (isDemo) {
      return { label: 'DEMO', type: 'demo', color: '#d97706', bg: '#fef3c7' }
    }
    return { label: 'PAID', type: 'paid', color: '#16a34a', bg: '#dcfce7' }
  }

  const fetchUsers = useCallback(async () => {
    setLoading(true)
    try {
      const d = await api('/api/admin/users')
      if (d.success) {
        setUsers(d.users || [])
      }
    } catch (e) {
      notify('उपयोगकर्ता लोड करने में त्रुटि: ' + e.message)
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    fetchUsers()
  }, [fetchUsers])

  const toggleStatus = async (u) => {
    setActionLoading(u.userId)
    try {
      const d = await api(`/api/admin/users/${u.userId}/toggle-status`, { method: 'POST' })
      if (d.success) {
        notify(`User ${u.name || u.userId} is now ${d.status}`)
        setUsers(prev => prev.map(item => item.userId === u.userId ? { ...item, status: d.status } : item))
      }
    } catch (e) {
      notify('Status update failed: ' + e.message)
    } finally {
      setActionLoading('')
    }
  }

  const sendPassword = async (u) => {
    const confirmSend = window.confirm(`क्या आप यूजर ${u.name || u.userId} (${u.mobile || u.username}) के लिए नया पासवर्ड जेनरेट करके उनके WhatsApp पर भेजना चाहते हैं?`)
    if (!confirmSend) return

    setActionLoading('pwd-' + u.userId)
    try {
      const d = await api(`/api/admin/users/${u.userId}/send-password`, { method: 'POST' })
      if (d.success) {
        setSentNotice({ userId: u.userId, mobile: u.mobile || u.username })
        notify(`नया पासवर्ड ${u.mobile || u.username} के WhatsApp पर भेज दिया गया है!`)
      }
    } catch (e) {
      notify('पासवर्ड भेजने में त्रुटि: ' + e.message)
    } finally {
      setActionLoading('')
    }
  }

  const openEdit = (u) => {
    setEditingUser(u)
    setEditForm({
      name: u.name || '',
      mobile: u.mobile || u.username || '',
      plan: u.plan || '',
      smsPlan: u.smsPlan || '',
      planApiPlan: u.planApiPlan || '',
      planApiHits: u.planApiHits !== undefined ? u.planApiHits : 0,
      gstPlan: u.gstPlan || '',
      walletBalance: Number(u.walletBalance || 0),
      role: u.role || 'user',
      status: u.status || 'active'
    })
  }

  const saveEdit = async (e) => {
    e.preventDefault()
    if (!editingUser) return
    setSavingEdit(true)
    try {
      const d = await api(`/api/admin/users/${editingUser.userId}`, {
        method: 'PUT',
        body: JSON.stringify(editForm)
      })
      if (d.success) {
        notify('User profile updated successfully!')
        setUsers(prev => prev.map(item => item.userId === editingUser.userId ? { ...item, ...editForm } : item))
        setEditingUser(null)
      }
    } catch (e) {
      notify('Update failed: ' + e.message)
    } finally {
      setSavingEdit(false)
    }
  }

  const calcDaysLeft = (expIso) => {
    if (!expIso) return 7
    const ms = new Date(expIso).getTime() - Date.now()
    if (isNaN(ms) || ms <= 0) return 0
    return Math.max(1, Math.ceil(ms / 86400000))
  }

  const openManageDemo = async (u) => {
    setManagingDemoUser(u)
    setDemoTab('whatsapp')
    setLoadingDemoModal(true)
    try {
      const res = await api(`/api/admin/users/${u.userId}/demo`)
      const usr = res?.user || u
      const g = res?.globalDefaults || {}
      const ov = usr.demoOverrides || {}
      const used = Array.isArray(usr.usedDemos) ? usr.usedDemos : []
      const now = Date.now()
      const isExpFuture = (exp) => Boolean(exp && new Date(exp).getTime() > now)

      setUserDemoForm({
        whatsapp: {
          active: ov.whatsapp?.enabled !== undefined ? ov.whatsapp.enabled : Boolean(usr.plan && isExpFuture(usr.planExpiresAt)),
          planName: usr.plan || ov.whatsapp?.planName || g.whatsapp?.planName || 'Demo Plan',
          validityMode: ov.whatsapp?.validityMode || g.whatsapp?.validityMode || 'days',
          demoDays: ov.whatsapp?.validityMode === 'till_hits' ? (ov.whatsapp?.demoDays || g.whatsapp?.demoDays || 7) : calcDaysLeft(usr.planExpiresAt),
          remainingHits: ov.whatsapp?.remainingHits !== undefined ? Number(ov.whatsapp.remainingHits) : Number(ov.whatsapp?.hits ?? g.whatsapp?.hits ?? 100),
          devices: Number(ov.whatsapp?.devices ?? g.whatsapp?.devices ?? 1),
          claimed: used.includes('whatsapp')
        },
        sms: {
          active: ov.sms?.enabled !== undefined ? ov.sms.enabled : Boolean(usr.smsPlan && isExpFuture(usr.smsPlanExpiresAt)),
          planName: usr.smsPlan || ov.sms?.planName || g.sms?.planName || 'SMS Demo Plan',
          validityMode: ov.sms?.validityMode || g.sms?.validityMode || 'days',
          demoDays: ov.sms?.validityMode === 'till_hits' ? (ov.sms?.demoDays || g.sms?.demoDays || 7) : calcDaysLeft(usr.smsPlanExpiresAt),
          remainingHits: ov.sms?.remainingHits !== undefined ? Number(ov.sms.remainingHits) : Number(ov.sms?.hits ?? g.sms?.hits ?? 50),
          claimed: used.includes('sms')
        },
        plan: {
          active: ov.plan?.enabled !== undefined ? ov.plan.enabled : Boolean(usr.planApiPlan && isExpFuture(usr.planApiExpiresAt)),
          planName: usr.planApiPlan || ov.plan?.planName || g.plan?.planName || 'Plan API Demo',
          validityMode: ov.plan?.validityMode || g.plan?.validityMode || 'days',
          demoDays: ov.plan?.validityMode === 'till_hits' ? (ov.plan?.demoDays || g.plan?.demoDays || 7) : calcDaysLeft(usr.planApiExpiresAt),
          remainingHits: usr.planApiHits !== undefined ? Number(usr.planApiHits) : Number(ov.plan?.remainingHits ?? g.plan?.hits ?? 100),
          claimed: used.includes('plan')
        },
        gst: {
          active: ov.gst?.enabled !== undefined ? ov.gst.enabled : Boolean(usr.gstPlan && isExpFuture(usr.gstPlanExpiresAt)),
          planName: usr.gstPlan || ov.gst?.planName || g.gst?.planName || 'GST Demo',
          validityMode: ov.gst?.validityMode || g.gst?.validityMode || 'days',
          demoDays: ov.gst?.validityMode === 'till_hits' ? (ov.gst?.demoDays || g.gst?.demoDays || 7) : calcDaysLeft(usr.gstPlanExpiresAt),
          remainingHits: ov.gst?.remainingHits !== undefined ? Number(ov.gst.remainingHits) : Number(ov.gst?.hits ?? g.gst?.hits ?? 20),
          claimed: used.includes('gst')
        }
      })
    } catch (e) {
      notify('User demo लोड करने में त्रुटि: ' + e.message)
      setManagingDemoUser(null)
    } finally {
      setLoadingDemoModal(false)
    }
  }

  const saveManageDemo = async (e) => {
    e.preventDefault()
    if (!managingDemoUser || !userDemoForm) return
    setSavingUserDemo(true)
    try {
      const payload = {
        whatsapp: {
          active: Boolean(userDemoForm.whatsapp.active),
          planName: userDemoForm.whatsapp.planName,
          validityMode: userDemoForm.whatsapp.validityMode,
          demoDays: Math.max(0, parseInt(userDemoForm.whatsapp.demoDays, 10) || 0),
          hits: Math.max(0, parseInt(userDemoForm.whatsapp.remainingHits, 10) || 0),
          remainingHits: Math.max(0, parseInt(userDemoForm.whatsapp.remainingHits, 10) || 0),
          devices: Math.min(10, Math.max(1, parseInt(userDemoForm.whatsapp.devices, 10) || 1)),
          claimed: Boolean(userDemoForm.whatsapp.claimed)
        },
        sms: {
          active: Boolean(userDemoForm.sms.active),
          planName: userDemoForm.sms.planName,
          validityMode: userDemoForm.sms.validityMode,
          demoDays: Math.max(0, parseInt(userDemoForm.sms.demoDays, 10) || 0),
          hits: Math.max(0, parseInt(userDemoForm.sms.remainingHits, 10) || 0),
          remainingHits: Math.max(0, parseInt(userDemoForm.sms.remainingHits, 10) || 0),
          claimed: Boolean(userDemoForm.sms.claimed)
        },
        plan: {
          active: Boolean(userDemoForm.plan.active),
          planName: userDemoForm.plan.planName,
          validityMode: userDemoForm.plan.validityMode,
          demoDays: Math.max(0, parseInt(userDemoForm.plan.demoDays, 10) || 0),
          hits: Math.max(0, parseInt(userDemoForm.plan.remainingHits, 10) || 0),
          remainingHits: Math.max(0, parseInt(userDemoForm.plan.remainingHits, 10) || 0),
          claimed: Boolean(userDemoForm.plan.claimed)
        },
        gst: {
          active: Boolean(userDemoForm.gst.active),
          planName: userDemoForm.gst.planName,
          validityMode: userDemoForm.gst.validityMode,
          demoDays: Math.max(0, parseInt(userDemoForm.gst.demoDays, 10) || 0),
          hits: Math.max(0, parseInt(userDemoForm.gst.remainingHits, 10) || 0),
          remainingHits: Math.max(0, parseInt(userDemoForm.gst.remainingHits, 10) || 0),
          claimed: Boolean(userDemoForm.gst.claimed)
        }
      }
      const d = await api(`/api/admin/users/${managingDemoUser.userId}/demo`, {
        method: 'PUT',
        body: JSON.stringify({ services: payload })
      })
      if (d?.success) {
        notify(d.message || 'यूज़र का Demo अपडेट हो गया!')
        setManagingDemoUser(null)
        setUserDemoForm(null)
        fetchUsers()
      } else {
        notify(d?.message || 'Demo update failed')
      }
    } catch (e) {
      notify('Demo अपडेट करने में त्रुटि: ' + e.message)
    } finally {
      setSavingUserDemo(false)
    }
  }

  const filteredUsers = useMemo(() => {
    return users.filter(u => {
      const term = search.toLowerCase().trim()
      const matchesSearch = !term || (
        (u.name && u.name.toLowerCase().includes(term)) ||
        (u.userId && u.userId.toLowerCase().includes(term)) ||
        (u.username && u.username.toLowerCase().includes(term)) ||
        (u.mobile && u.mobile.toLowerCase().includes(term))
      )
      const matchesStatus = statusFilter === 'all' || u.status === statusFilter
      const matchesWa = waFilter === 'all' || (
        waFilter === 'connected' ? u.whatsappStatus === 'connected' :
        waFilter === 'waiting' ? (u.whatsappStatus === 'waiting' || u.whatsappStatus === 'connecting') :
        (u.whatsappStatus === 'disconnected' || !u.whatsappStatus)
      )
      return matchesSearch && matchesStatus && matchesWa
    })
  }, [users, search, statusFilter, waFilter])

  const downloadExcel = () => {
    if (!filteredUsers || filteredUsers.length === 0) {
      notify('डाउनलोड करने के लिए कोई उपयोगकर्ता उपलब्ध नहीं है (No users to export)')
      return
    }
    try {
      const exportData = filteredUsers.map((u, i) => ({
        '#': i + 1,
        'User ID': u.userId || '',
        'Full Name': u.name || u.username || 'N/A',
        'Mobile Number': u.mobile || u.username || '',
        'Role': (u.role || 'user').toUpperCase(),
        'WhatsApp Plan': u.plan || 'None',
        'WhatsApp Plan Status': getServiceStatus(u.plan, u.planExpiresAt).label,
        'SMS Gateway Plan': u.smsPlan || 'None',
        'SMS Plan Status': getServiceStatus(u.smsPlan, u.smsPlanExpiresAt).label,
        'Plan API Plan': u.planApiPlan || 'None',
        'Plan API Hits': u.planApiHits || 0,
        'GST Portal Plan': u.gstPlan || 'None',
        'Wallet Balance (Rs)': Number(u.walletBalance || 0).toFixed(2),
        'Demos Claimed': Array.isArray(u.usedDemos) ? u.usedDemos.join(', ') : 'None',
        'Account Status': u.status === 'active' ? 'Active' : 'Inactive',
        'WhatsApp Status': u.whatsappStatus === 'connected' ? 'Connected' : (u.whatsappStatus === 'waiting' || u.whatsappStatus === 'connecting') ? 'Waiting Scan' : 'Disconnected',
        'WhatsApp Phone': u.whatsappPhone ? `+${u.whatsappPhone}` : (u.whatsappStatus === 'connected' ? `+${u.mobile || ''}` : 'N/A'),
        'Joined Date': u.createdAt ? new Date(u.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : 'N/A'
      }))

      const ws = XLSX.utils.json_to_sheet(exportData)
      ws['!cols'] = [
        { wch: 6 },
        { wch: 16 },
        { wch: 24 },
        { wch: 18 },
        { wch: 12 },
        { wch: 20 },
        { wch: 16 },
        { wch: 18 },
        { wch: 20 },
        { wch: 18 },
      ]
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Users_List')
      const today = new Date().toISOString().slice(0, 10)
      XLSX.writeFile(wb, `zendash_users_list_${today}.xlsx`)
      notify('✓ Users list downloaded as Excel (.xlsx)!')
    } catch (err) {
      notify('Excel export error: ' + err.message)
    }
  }

  const avatarPalettes = [
    'linear-gradient(135deg, #705ec8, #9b88f8)',
    'linear-gradient(135deg, #fb1c52, #f96387)',
    'linear-gradient(135deg, #2dce89, #48e5a3)',
    'linear-gradient(135deg, #1170e4, #5398f5)',
    'linear-gradient(135deg, #f7b731, #fbd37a)',
    'linear-gradient(135deg, #0d9488, #2dd4bf)',
    'linear-gradient(135deg, #e83e8c, #f37ba9)',
  ]

  return (
    <section className="page-user-management">
      {/* Compact User Management Toolbar (3 Filters left-to-right + Download Excel & Refresh buttons + Count) */}
      <div className="users-compact-toolbar mb-2">
        <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 w-100">
          {/* Left: 3 Compact Filters + Actions */}
          <div className="d-flex flex-wrap align-items-center gap-2">
            {/* Filter 1: Search Box */}
            <div style={{ position: 'relative', width: 200, minWidth: 150 }}>
              <svg 
                width="13" 
                height="13" 
                viewBox="0 0 24 24" 
                fill="none" 
                stroke="#8fa0b2" 
                strokeWidth="2" 
                strokeLinecap="round" 
                strokeLinejoin="round" 
                style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
              >
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input 
                type="text" 
                className="form-control filter-control"
                placeholder="Search user, mobile, ID..." 
                value={search} 
                onChange={e => setSearch(e.target.value)}
                style={{ paddingLeft: 27, paddingRight: search ? 24 : 8, height: 32, fontSize: '0.8rem' }}
              />
              {search && (
                <button 
                  onClick={() => setSearch('')}
                  style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'transparent', color: '#9ca3af', cursor: 'pointer', fontSize: 13, padding: 0 }}
                  title="Clear search"
                >
                  ×
                </button>
              )}
            </div>

            {/* Filter 2: Account Status */}
            <select 
              className="form-control filter-control filter-select" 
              value={statusFilter} 
              onChange={e => setStatusFilter(e.target.value)}
              style={{ height: 32, width: 'auto', minWidth: 130, cursor: 'pointer', fontSize: '0.8rem' }}
            >
              <option value="all">Account: All</option>
              <option value="active">Active Only (सक्रिय)</option>
              <option value="inactive">Inactive Only (निष्क्रिय)</option>
            </select>

            {/* Filter 3: WhatsApp Status */}
            <select 
              className="form-control filter-control filter-select" 
              value={waFilter} 
              onChange={e => setWaFilter(e.target.value)}
              style={{ height: 32, width: 'auto', minWidth: 140, cursor: 'pointer', fontSize: '0.8rem' }}
            >
              <option value="all">WhatsApp: All</option>
              <option value="connected">Connected 🟢</option>
              <option value="waiting">Waiting Scan 🟡</option>
              <option value="disconnected">Not Connected ⚪</option>
            </select>

            {/* Download Excel Button */}
            <button 
              className="btn btn-outline-primary"
              onClick={downloadExcel}
              title="Download Users List to Excel (.xlsx)"
              style={{ height: 32, padding: '0 10px', fontSize: '0.78rem' }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
              </svg>
              <span>Download Excel</span>
            </button>

            {/* Refresh Button */}
            <button 
              className="btn btn-primary"
              onClick={fetchUsers}
              disabled={loading}
              title="Refresh Users List"
              style={{ height: 32, padding: '0 10px', fontSize: '0.78rem' }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={loading ? 'spin-icon' : ''}>
                <polyline points="23 4 23 10 17 10"></polyline>
                <polyline points="1 20 1 14 7 14"></polyline>
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
              </svg>
              <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
            </button>
          </div>

          {/* Right: Showing Counter */}
          <div className="text-muted" style={{ fontSize: '0.78rem', fontWeight: 600, whiteSpace: 'nowrap' }}>
            Showing <strong style={{ color: '#705ec8' }}>{filteredUsers.length}</strong> of {users.length} Users
          </div>
        </div>
      </div>

      {/* Temporary Password Notice Alert */}
      {sentNotice && (
        <div className="alert alert-success d-flex align-items-center justify-content-between mb-2 p-2 px-3" style={{ borderRadius: 8, border: '1px solid #7ae0bd', background: '#e9f8f2', color: '#055b44', fontSize: '0.82rem' }}>
          <div>
            ✓ <strong>Password Sent to WhatsApp!</strong> User <strong>{sentNotice.mobile}</strong> ({sentNotice.userId}) के WhatsApp पर नया पासवर्ड सुरक्षित रूप से भेज दिया गया है।
          </div>
          <button onClick={() => setSentNotice(null)} style={{ background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: '#055b44', fontWeight: 700 }}>×</button>
        </div>
      )}

      {/* Compact Users Table Card */}
      <div className="users-table-card">
        <div className="table-responsive">
          <table className="users-table-compact table-hover">
            <thead>
              <tr>
                <th style={{ width: 36, textAlign: 'center' }}>#</th>
                <th style={{ minWidth: 140 }}>User</th>
                <th style={{ minWidth: 140 }}>Mobile / WA</th>
                <th style={{ minWidth: 240 }}>4 Services Plans (Paid / Demo)</th>
                <th style={{ minWidth: 130 }}>Demos Claimed</th>
                <th style={{ minWidth: 90 }}>Joined</th>
                <th style={{ minWidth: 70 }}>Status</th>
                <th style={{ minWidth: 130, textAlign: 'center' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: '24px 16px', color: '#6b7280' }}>
                    <div className="spinner-border spinner-border-sm text-primary" role="status" style={{ marginRight: 8, display: 'inline-block' }}></div>
                    उपयोगकर्ता लोड हो रहे हैं (Loading users)...
                  </td>
                </tr>
              ) : filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: '24px 16px', color: '#6b7280' }}>
                    <div style={{ fontSize: 22, marginBottom: 4 }}>🔍</div>
                    <strong style={{ display: 'block', fontSize: 13, color: 'var(--text-main, #282f53)' }}>कोई उपयोगकर्ता नहीं मिला</strong>
                    <span style={{ fontSize: 12, color: 'var(--text-muted, #8fa0b2)' }}>No users found matching your search or filters.</span>
                  </td>
                </tr>
              ) : (
                filteredUsers.map((u, index) => {
                  const avatarLetter = (u.name || u.username || 'U')[0].toUpperCase()
                  const avatarBg = avatarPalettes[index % avatarPalettes.length]

                  return (
                    <tr key={u.userId || u._id}>
                      {/* # */}
                      <td style={{ textAlign: 'center', color: '#8fa0b2', fontWeight: 600, fontSize: 12 }}>
                        {index + 1}
                      </td>

                      {/* User */}
                      <td>
                        <div className="d-flex align-items-center" style={{ gap: 8 }}>
                          <span 
                            className="avatar-compact"
                            style={{ background: avatarBg }}
                          >
                            {avatarLetter}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600, color: 'var(--text-main, #282f53)', fontSize: '0.82rem', lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {u.name || u.username || 'No Name'}
                            </div>
                            <div className="d-flex align-items-center gap-1" style={{ marginTop: 2 }}>
                              <span className="text-muted" style={{ fontFamily: 'monospace', fontSize: 10 }}>
                                {u.userId}
                              </span>
                              <span className={`badge ${u.role === 'admin' ? 'badge-primary-light' : 'badge-secondary-light'}`} style={{ fontSize: 9, padding: '1px 5px', lineHeight: 1 }}>
                                {u.role || 'user'}
                              </span>
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Mobile / WhatsApp */}
                      <td>
                        <div style={{ fontWeight: 600, color: 'var(--text-main, #282f53)', fontSize: '0.8rem', lineHeight: 1.2 }}>
                          +91 {u.mobile || u.username}
                        </div>
                        <div style={{ marginTop: 2 }}>
                          {u.whatsappStatus === 'connected' ? (
                            <span className="badge badge-success-light d-inline-flex align-items-center" style={{ fontSize: 10, padding: '1px 6px', lineHeight: 1.2 }}>
                              <span className="dot-label bg-success" style={{ width: 5, height: 5, marginRight: 4 }}></span>
                              Connected {u.whatsappPhone ? `(+${u.whatsappPhone})` : ''}
                            </span>
                          ) : u.whatsappStatus === 'connecting' || u.whatsappStatus === 'waiting' ? (
                            <span className="badge badge-warning-light d-inline-flex align-items-center" style={{ fontSize: 10, padding: '1px 6px', lineHeight: 1.2 }}>
                              <span className="dot-label bg-warning" style={{ width: 5, height: 5, marginRight: 4 }}></span>
                              Waiting Scan
                            </span>
                          ) : (
                            <span className="badge badge-danger-light d-inline-flex align-items-center" style={{ fontSize: 10, padding: '1px 6px', lineHeight: 1.2 }}>
                              <span className="dot-label bg-danger" style={{ width: 5, height: 5, marginRight: 4 }}></span>
                              Not Connected
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 4 Services Plans (WhatsApp, SMS, Plan API, GST+) */}
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3.5, minWidth: 220, fontSize: 11 }}>
                          {/* WhatsApp */}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ color: '#1e293b', fontWeight: 600 }}>💬 WA: <strong>{u.plan || 'No Plan'}</strong></span>
                            {(() => {
                              const s = getServiceStatus(u.plan, u.planExpiresAt)
                              return <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 4, fontWeight: 800, color: s.color, background: s.bg, border: `1px solid ${s.color}30` }}>{s.label}</span>
                            })()}
                          </div>
                          {/* SMS */}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ color: '#1e293b', fontWeight: 600 }}>📱 SMS: <strong>{u.smsPlan || 'No Plan'}</strong></span>
                            {(() => {
                              const s = getServiceStatus(u.smsPlan, u.smsPlanExpiresAt)
                              return <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 4, fontWeight: 800, color: s.color, background: s.bg, border: `1px solid ${s.color}30` }}>{s.label}</span>
                            })()}
                          </div>
                          {/* Plan API */}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ color: '#1e293b', fontWeight: 600 }}>⚡ Plan: <strong>{u.planApiPlan || 'No Plan'}</strong> <small style={{ color: '#64748b' }}>({u.planApiHits || 0} hits)</small></span>
                            {(() => {
                              const s = getServiceStatus(u.planApiPlan, u.planApiExpiresAt)
                              return <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 4, fontWeight: 800, color: s.color, background: s.bg, border: `1px solid ${s.color}30` }}>{s.label}</span>
                            })()}
                          </div>
                          {/* GST+ */}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ color: '#1e293b', fontWeight: 600 }}>🏛️ GST: <strong>{u.gstPlan || 'No Plan'}</strong> <small style={{ color: '#16a34a', fontWeight: 700 }}>(₹{Number(u.walletBalance || 0).toFixed(0)})</small></span>
                            {(() => {
                              const s = getServiceStatus(u.gstPlan, u.gstPlanExpiresAt)
                              return <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 4, fontWeight: 800, color: s.color, background: s.bg, border: `1px solid ${s.color}30` }}>{s.label}</span>
                            })()}
                          </div>
                        </div>
                      </td>

                      {/* Demos Claimed */}
                      <td>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, minWidth: 125, fontSize: 10 }}>
                          {[
                            { key: 'whatsapp', icon: '💬', label: 'WA' },
                            { key: 'sms', icon: '📱', label: 'SMS' },
                            { key: 'plan', icon: '⚡', label: 'Plan' },
                            { key: 'gst', icon: '🏛️', label: 'GST' }
                          ].map(srv => {
                            const isClaimed = Array.isArray(u.usedDemos) && u.usedDemos.includes(srv.key)
                            return (
                              <span 
                                key={srv.key}
                                title={isClaimed ? `${srv.label} demo claimed` : `${srv.label} demo available`}
                                style={{
                                  padding: '2px 4px',
                                  borderRadius: 4,
                                  fontWeight: 700,
                                  background: isClaimed ? '#dbeafe' : '#f8fafc',
                                  color: isClaimed ? '#1d4ed8' : '#94a3b8',
                                  border: isClaimed ? '1px solid #bfdbfe' : '1px solid #e2e8f0',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 2
                                }}
                              >
                                <span>{srv.icon}</span>
                                <span>{srv.label}</span>
                                <span>{isClaimed ? '✓' : '○'}</span>
                              </span>
                            )
                          })}
                        </div>
                      </td>

                      {/* Joined Date */}
                      <td style={{ fontSize: '0.78rem', color: 'var(--text-muted, #505d69)', whiteSpace: 'nowrap' }}>
                        {u.createdAt ? new Date(u.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : 'N/A'}
                      </td>

                      {/* Account Status */}
                      <td>
                        {u.status === 'active' ? (
                          <span className="badge badge-success-light" style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4, lineHeight: 1.2 }}>
                            Active
                          </span>
                        ) : (
                          <span className="badge badge-danger-light" style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4, lineHeight: 1.2 }}>
                            Inactive
                          </span>
                        )}
                      </td>

                      {/* Actions */}
                      <td style={{ textAlign: 'center' }}>
                        <div className="d-inline-flex align-items-center justify-content-center gap-1">
                          <button 
                            className="btn btn-white btn-table-action" 
                            type="button" 
                            onClick={() => openEdit(u)}
                            title="Edit profile"
                            style={{ border: '1px solid var(--border-color, #e1e7ee)', color: 'var(--text-main, #282f53)' }}
                          >
                            Edit
                          </button>
                          <button 
                            className="btn btn-table-action" 
                            type="button" 
                            onClick={() => openManageDemo(u)}
                            title="केवल इस यूज़र का Demo कम या ज़्यादा करें"
                            style={{ border: '1px solid #f59e0b', background: '#fffbeb', color: '#b45309', fontWeight: 700 }}
                          >
                            🎁 Manage Demo
                          </button>
                          <button 
                            className={`btn btn-table-action ${u.status === 'active' ? 'btn-outline-danger' : 'btn-outline-success'}`}
                            type="button" 
                            onClick={() => toggleStatus(u)}
                            disabled={actionLoading === u.userId}
                            title={u.status === 'active' ? 'Deactivate user account' : 'Activate user account'}
                          >
                            {actionLoading === u.userId ? '...' : u.status === 'active' ? 'Deactivate' : 'Activate'}
                          </button>
                          <button 
                            className="btn btn-outline-primary btn-table-action"
                            type="button" 
                            onClick={() => sendPassword(u)}
                            disabled={actionLoading === 'pwd-' + u.userId}
                            title="Send new random password to user WhatsApp"
                          >
                            {actionLoading === 'pwd-' + u.userId ? '...' : '🔑 Pwd'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Zendash Edit User Modal */}
      {editingUser && (
        <div className="modal-overlay" onClick={() => setEditingUser(null)}>
          <div className="modal-content-card" onClick={e => e.stopPropagation()} style={{ maxWidth: 520, borderRadius: 16 }}>
            <div className="modal-header" style={{ padding: '16px 22px', borderBottom: '1px solid #eef2f6' }}>
              <h5 className="modal-title font-weight-bold" style={{ margin: 0, fontSize: 16, color: 'var(--text-main, #282f53)' }}>
                Edit User: {editingUser.name || editingUser.userId}
              </h5>
              <button 
                type="button" 
                onClick={() => setEditingUser(null)}
                style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', color: '#8a98ac', fontWeight: 600 }}
              >
                ×
              </button>
            </div>
            <form onSubmit={saveEdit}>
              <div className="modal-body" style={{ padding: 22 }}>
                <div className="form-group mb-3">
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 6 }}>
                    Full Name (नाम)
                  </label>
                  <input 
                    type="text" 
                    className="form-control"
                    value={editForm.name} 
                    onChange={e => setEditForm(prev => ({ ...prev, name: e.target.value }))} 
                    placeholder="Enter full name"
                    style={{ height: 40, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '8px 12px' }}
                  />
                </div>
                <div className="form-group mb-3">
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 6 }}>
                    WhatsApp Mobile Number
                  </label>
                  <input 
                    type="text" 
                    className="form-control"
                    value={editForm.mobile} 
                    onChange={e => setEditForm(prev => ({ ...prev, mobile: e.target.value }))} 
                    placeholder="10 digit mobile"
                    style={{ height: 40, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '8px 12px' }}
                  />
                </div>
                <div className="row g-2 mb-3">
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      💬 WhatsApp Plan
                    </label>
                    <input 
                      type="text" 
                      className="form-control"
                      value={editForm.plan} 
                      onChange={e => setEditForm(prev => ({ ...prev, plan: e.target.value }))}
                      placeholder="e.g. Startup, Business, Demo Plan"
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    />
                  </div>
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      📱 SMS Gateway Plan
                    </label>
                    <input 
                      type="text" 
                      className="form-control"
                      value={editForm.smsPlan} 
                      onChange={e => setEditForm(prev => ({ ...prev, smsPlan: e.target.value }))}
                      placeholder="e.g. SMS Basic, SMS Demo Plan"
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    />
                  </div>
                </div>

                <div className="row g-2 mb-3">
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      ⚡ Plan API Plan
                    </label>
                    <input 
                      type="text" 
                      className="form-control"
                      value={editForm.planApiPlan} 
                      onChange={e => setEditForm(prev => ({ ...prev, planApiPlan: e.target.value }))}
                      placeholder="e.g. Plan API Demo, 50k Hits"
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    />
                  </div>
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      ⚡ Plan API Hits Remaining
                    </label>
                    <input 
                      type="number" min="0"
                      className="form-control"
                      value={editForm.planApiHits} 
                      onChange={e => setEditForm(prev => ({ ...prev, planApiHits: e.target.value }))}
                      placeholder="100"
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    />
                  </div>
                </div>

                <div className="row g-2 mb-3">
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      🏛️ GST Portal Plan
                    </label>
                    <input 
                      type="text" 
                      className="form-control"
                      value={editForm.gstPlan} 
                      onChange={e => setEditForm(prev => ({ ...prev, gstPlan: e.target.value }))}
                      placeholder="e.g. GST Demo, Pay-Per-Hit"
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    />
                  </div>
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      👛 Wallet Balance (₹)
                    </label>
                    <input 
                      type="number" min="0" step="0.5"
                      className="form-control"
                      value={editForm.walletBalance} 
                      onChange={e => setEditForm(prev => ({ ...prev, walletBalance: e.target.value }))}
                      placeholder="0.00"
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    />
                  </div>
                </div>

                <div className="row g-2 mb-3">
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      Role
                    </label>
                    <select 
                      className="form-control"
                      value={editForm.role} 
                      onChange={e => setEditForm(prev => ({ ...prev, role: e.target.value }))}
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    >
                      <option value="user">User</option>
                      <option value="admin">Admin</option>
                    </select>
                  </div>
                  <div className="col-6">
                    <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#334455', marginBottom: 4 }}>
                      Account Status
                    </label>
                    <select 
                      className="form-control"
                      value={editForm.status} 
                      onChange={e => setEditForm(prev => ({ ...prev, status: e.target.value }))}
                      style={{ height: 38, borderRadius: 8, border: '1px solid var(--border-color, #d4dce4)', width: '100%', padding: '6px 10px', fontSize: 13 }}
                    >
                      <option value="active">Active (सक्रिय)</option>
                      <option value="inactive">Inactive (निष्क्रिय)</option>
                    </select>
                  </div>
                </div>
              </div>
              <div className="modal-footer" style={{ padding: '14px 22px', background: 'var(--header-bg, #f8fafc)', borderTop: '1px solid #eef2f6', display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button 
                  type="button" 
                  className="btn btn-white"
                  onClick={() => setEditingUser(null)}
                  style={{ border: '1px solid var(--border-color, #d6dee6)', borderRadius: 8, padding: '7px 16px', fontSize: 13, fontWeight: 600 }}
                >
                  Cancel
                </button>
                <button 
                  type="submit" 
                  className="btn btn-primary"
                  disabled={savingEdit}
                  style={{ borderRadius: 8, padding: '7px 20px', fontSize: 13, fontWeight: 600 }}
                >
                  {savingEdit ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Per-User Manage Demo Modal */}
      {managingDemoUser && (
        <div className="modal-overlay" onClick={() => setManagingDemoUser(null)}>
          <div className="modal-content-card" onClick={e => e.stopPropagation()} style={{ maxWidth: 620, borderRadius: 16 }}>
            <div className="modal-header" style={{ padding: '16px 22px', borderBottom: '1px solid #eef2f6', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <h5 className="modal-title font-weight-bold" style={{ margin: 0, fontSize: 16, color: '#1e293b' }}>
                  🎁 Manage Demo: {managingDemoUser.name || managingDemoUser.userId}
                </h5>
                <small style={{ color: '#64748b' }}>
                  User ID: {managingDemoUser.userId} · Mobile: {managingDemoUser.mobile || managingDemoUser.username} (बदलाव केवल इसी यूज़र अकाउंट पर लागू होंगे)
                </small>
              </div>
              <button
                type="button"
                onClick={() => setManagingDemoUser(null)}
                style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', color: '#64748b' }}
              >
                ×
              </button>
            </div>

            {loadingDemoModal || !userDemoForm ? (
              <div style={{ padding: 40, textAlign: 'center', color: '#64748b' }}>Loading user demo data...</div>
            ) : (
              <form onSubmit={saveManageDemo}>
                <div style={{ padding: '18px 22px' }}>
                  {/* 4 Service Switcher Buttons */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, marginBottom: 16 }}>
                    {[
                      { id: 'whatsapp', label: 'WhatsApp', icon: '💬', color: '#16a34a', bg: '#f0fdf4' },
                      { id: 'sms', label: 'Mobile SMS', icon: '📱', color: '#0284c7', bg: '#f0f9ff' },
                      { id: 'plan', label: 'Plan API', icon: '⚡', color: '#d97706', bg: '#fffbeb' },
                      { id: 'gst', label: 'GST+', icon: '🏛️', color: '#7c3aed', bg: '#faf5ff' }
                    ].map(s => {
                      const isSel = demoTab === s.id
                      const srvObj = userDemoForm[s.id]
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => setDemoTab(s.id)}
                          style={{
                            padding: '10px 8px',
                            borderRadius: 10,
                            border: isSel ? `2px solid ${s.color}` : '1px solid #e2e8f0',
                            background: isSel ? s.bg : '#ffffff',
                            cursor: 'pointer',
                            textAlign: 'center',
                            fontWeight: 700,
                            fontSize: 12,
                            color: isSel ? s.color : '#334155'
                          }}
                        >
                          <div>{s.icon} {s.label}</div>
                          <div style={{ fontSize: 10, color: srvObj?.active ? '#16a34a' : '#dc2626', marginTop: 2 }}>
                            {srvObj?.active ? `${srvObj.remainingHits} Hits` : 'Inactive'}
                          </div>
                        </button>
                      )
                    })}
                  </div>

                  {/* Active Tab Form for Single User */}
                  {(() => {
                    const cur = userDemoForm[demoTab]
                    const setField = (k, v) => setUserDemoForm(prev => ({ ...prev, [demoTab]: { ...prev[demoTab], [k]: v } }))
                    return (
                      <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 12, padding: 16 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(cur.active)}
                              onChange={e => setField('active', e.target.checked)}
                              style={{ width: 16, height: 16 }}
                            />
                            <span>{cur.active ? '🟢 इस यूज़र के लिए Demo Active है' : '🔴 इस यूज़र का Demo बंद / Expire करें'}</span>
                          </label>

                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: '#475569', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(cur.claimed)}
                              onChange={e => setField('claimed', e.target.checked)}
                            />
                            <span>1-Time Demo Claimed ✓</span>
                          </label>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                          <div>
                            <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, color: '#334155', marginBottom: 4 }}>
                              PLAN NAME
                            </label>
                            <input
                              type="text"
                              className="form-control"
                              value={cur.planName}
                              onChange={e => setField('planName', e.target.value)}
                              style={{ height: 38, borderRadius: 8, width: '100%', padding: '6px 10px', fontSize: 13 }}
                            />
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, color: '#334155', marginBottom: 4 }}>
                              REMAINING HITS (कम या ज़्यादा करें)
                            </label>
                            <input
                              type="number"
                              min="0"
                              className="form-control"
                              value={cur.remainingHits}
                              onChange={e => setField('remainingHits', e.target.value)}
                              style={{ height: 38, borderRadius: 8, width: '100%', padding: '6px 10px', fontSize: 13, fontWeight: 700 }}
                            />
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, color: '#334155', marginBottom: 4 }}>
                              VALIDITY TYPE
                            </label>
                            <select
                              className="form-control"
                              value={cur.validityMode}
                              onChange={e => setField('validityMode', e.target.value)}
                              style={{ height: 38, borderRadius: 8, width: '100%', padding: '6px 10px', fontSize: 13 }}
                            >
                              <option value="days">📅 Fixed Days Allowed</option>
                              <option value="till_hits">♾️ Till Hit Validity</option>
                            </select>
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, color: '#334155', marginBottom: 4 }}>
                              DAYS FROM TODAY (कम / ज़्यादा दिन)
                            </label>
                            <input
                              type="number"
                              min="0"
                              max="3650"
                              disabled={cur.validityMode === 'till_hits'}
                              className="form-control"
                              value={cur.validityMode === 'till_hits' ? '' : cur.demoDays}
                              onChange={e => setField('demoDays', e.target.value)}
                              placeholder={cur.validityMode === 'till_hits' ? 'Till Hits Finish' : '7'}
                              style={{ height: 38, borderRadius: 8, width: '100%', padding: '6px 10px', fontSize: 13, fontWeight: 700 }}
                            />
                          </div>

                          {demoTab === 'whatsapp' && (
                            <div style={{ gridColumn: 'span 2' }}>
                              <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, color: '#166534', marginBottom: 4 }}>
                                📱 ALLOWED WHATSAPP DEVICES (केवल इस यूज़र के लिए)
                              </label>
                              <input
                                type="number"
                                min="1"
                                max="10"
                                className="form-control"
                                value={cur.devices ?? 1}
                                onChange={e => setField('devices', e.target.value)}
                                style={{ height: 38, borderRadius: 8, width: '100%', padding: '6px 10px', fontSize: 13, fontWeight: 700 }}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })()}
                </div>

                <div className="modal-footer" style={{ padding: '14px 22px', background: '#f8fafc', borderTop: '1px solid #eef2f6', display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                  <button
                    type="button"
                    className="btn btn-white"
                    onClick={() => setManagingDemoUser(null)}
                    style={{ border: '1px solid #d6dee6', borderRadius: 8, padding: '7px 16px', fontSize: 13, fontWeight: 600 }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={savingUserDemo}
                    style={{ borderRadius: 8, padding: '7px 20px', fontSize: 13, fontWeight: 700 }}
                  >
                    {savingUserDemo ? 'Saving…' : '💾 Save User Demo'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
