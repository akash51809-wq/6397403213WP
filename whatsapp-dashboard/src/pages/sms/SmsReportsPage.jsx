import React, { useState, useEffect, useMemo, useRef } from 'react'
import * as XLSX from 'xlsx'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'
import '../../styles/reports.css'

function getTodayDDMMYYYY() {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    }).formatToParts(new Date());
    const d = parts.find(p => p.type === 'day')?.value || '01';
    const m = parts.find(p => p.type === 'month')?.value || '01';
    const y = parts.find(p => p.type === 'year')?.value || '2026';
    return `${d}-${m}-${y}`;
  } catch {
    const now = new Date();
    return `${String(now.getDate()).padStart(2, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${now.getFullYear()}`;
  }
}

function toIsoDateStr(val) {
  if (!val) return ''
  const str = String(val).trim()
  const sep = str.includes('-') ? '-' : (str.includes('/') ? '/' : '')
  if (sep) {
    const p = str.split(sep)
    if (p.length === 3 && p[0].length === 2 && p[2].length === 4) {
      return `${p[2]}-${p[1]}-${p[0]}`
    }
    if (p.length === 3 && p[0].length === 4) {
      return `${p[0]}-${p[1]}-${p[2]}`
    }
  }
  return ''
}

function parseDateInput(val) {
  const iso = toIsoDateStr(val)
  if (iso) {
    const [y, m, d] = iso.split('-').map(Number)
    if (y && m && d) return new Date(y, m - 1, d, 0, 0, 0, 0)
  }
  if (!val) return null
  const dt = new Date(String(val).trim())
  return isNaN(dt.getTime()) ? null : dt
}

export default function SmsReportsPage() {
  const { notify } = useAuth()
  const [messages, setMessages] = useState([])
  const [simCounters, setSimCounters] = useState([])
  const [dailyLimitPerSim, setDailyLimitPerSim] = useState(100)
  const [dateIst, setDateIst] = useState('')
  const [loading, setLoading] = useState(true)

  // Filter States (default to current date in IST)
  const [pageSize, setPageSize] = useState('25')
  const [fromDate, setFromDate] = useState(() => getTodayDDMMYYYY())
  const [toDate, setToDate] = useState(() => getTodayDDMMYYYY())
  const [senderFilter, setSenderFilter] = useState('')
  const [simFilter, setSimFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [searchMsg, setSearchMsg] = useState('')

  // Pagination & View Modal
  const [currentPage, setCurrentPage] = useState(1)
  const [selectedSms, setSelectedSms] = useState(null)

  const fromDateRef = useRef(null)
  const toDateRef = useRef(null)

  const loadData = async (isInitial = false) => {
    try {
      if (isInitial) setLoading(true)
      const token = getToken()
      const qs = new URLSearchParams({ limit: '1000' })
      const fIso = toIsoDateStr(fromDate)
      const tIso = toIsoDateStr(toDate)
      if (fIso) qs.set('fromDate', fIso)
      if (tIso) qs.set('toDate', tIso)
      const res = await fetch(`/api/sms/reports?${qs.toString()}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      }).then(r => r.json())
      if (res.success) {
        setMessages(res.reports || [])
        setSimCounters(res.simCounters || [])
        setDailyLimitPerSim(res.dailyLimitPerSim || 100)
        setDateIst(res.dateIst || '')
      }
    } catch (err) {
      if (isInitial) notify('SMS reports load error: ' + err.message)
    } finally {
      if (isInitial) setLoading(false)
    }
  }

  useEffect(() => {
    loadData(true)
    const timer = setInterval(() => loadData(false), 8000)
    return () => clearInterval(timer)
  }, [fromDate, toDate])

  // Reset Filters
  const resetFilters = () => {
    const today = getTodayDDMMYYYY()
    setPageSize('25')
    setFromDate(today)
    setToDate(today)
    setSenderFilter('')
    setSimFilter('all')
    setStatusFilter('all')
    setSearchMsg('')
    setCurrentPage(1)
    notify('Filters reset successfully.')
  }

  // Filter Computation
  const filteredMessages = useMemo(() => {
    return messages.filter(m => {
      // 1. From Date
      if (fromDate) {
        const mTime = m.created_at ? Number(m.created_at) : new Date(m.created_at_ist).getTime()
        const fDate = parseDateInput(fromDate)
        if (fDate && !isNaN(mTime) && mTime < fDate.getTime()) return false
      }

      // 2. To Date
      if (toDate) {
        const mTime = m.created_at ? Number(m.created_at) : new Date(m.created_at_ist).getTime()
        const tDate = parseDateInput(toDate)
        if (tDate && !isNaN(mTime)) {
          tDate.setHours(23, 59, 59, 999)
          if (mTime > tDate.getTime()) return false
        }
      }

      // 3. Recipient Filter
      if (senderFilter.trim()) {
        const q = senderFilter.toLowerCase().trim()
        const s = String(m.recipient || '').toLowerCase()
        if (!s.includes(q)) return false
      }

      // 4. SIM Slot Filter (1 or 2)
      if (simFilter !== 'all') {
        if (String(m.sim_slot) !== String(simFilter)) return false
      }

      // 5. Status Filter (Queued | Sent | Delivered | Failed)
      if (statusFilter !== 'all') {
        const st = String(m.status || 'QUEUED').toUpperCase()
        if (statusFilter === 'QUEUED') {
          if (st !== 'QUEUED' && st !== 'QUEUED_OFFLINE' && st !== 'DISPATCHED_TO_PHONE') return false
        } else if (statusFilter === 'SENT') {
          if (st !== 'SENT') return false
        } else if (statusFilter === 'DELIVERED') {
          if (st !== 'DELIVERED') return false
        } else if (statusFilter === 'FAILED') {
          if (st !== 'FAILED') return false
        }
      }

      // 6. Search Text
      if (searchMsg.trim()) {
        const q = searchMsg.toLowerCase().trim()
        const text = String(m.message || '').toLowerCase()
        if (!text.includes(q)) return false
      }

      return true
    })
  }, [messages, fromDate, toDate, senderFilter, simFilter, statusFilter, searchMsg])

  // Pagination Calculation
  const effPageSize = pageSize === 'All' ? (filteredMessages.length || 1) : Number(pageSize)
  const totalPages = Math.max(1, Math.ceil(filteredMessages.length / effPageSize))
  const safeCurrentPage = Math.min(currentPage, totalPages)

  const paginatedMessages = useMemo(() => {
    if (pageSize === 'All') return filteredMessages
    const start = (safeCurrentPage - 1) * effPageSize
    return filteredMessages.slice(start, start + effPageSize)
  }, [filteredMessages, safeCurrentPage, effPageSize, pageSize])

  // Format Date for table
  const formatDateTime = (dateVal) => {
    if (!dateVal) return '—'
    try {
      const d = new Date(dateVal)
      if (isNaN(d.getTime())) return dateVal
      const day = String(d.getDate()).padStart(2, '0')
      const month = String(d.getMonth() + 1).padStart(2, '0')
      const year = d.getFullYear()
      const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      return `${day}/${month}/${year} ${time}`
    } catch {
      return dateVal
    }
  }

  // Excel Export
  const exportReport = () => {
    if (filteredMessages.length === 0) {
      notify('No records found to export.')
      return
    }
    try {
      const exportData = filteredMessages.map((m, i) => ({
        'SL NO': i + 1,
        'Recipient': m.recipient || 'Unknown',
        'Device': m.device_name || m.device_id || 'Android Gateway',
        'SIM Slot': `SIM ${Number(m.sim_slot || 1)}`,
        'Message Text': m.message || '',
        'Sent At (IST)': m.created_at_ist || formatDateTime(m.created_at),
        'Status': m.status || 'DISPATCHED_TO_PHONE',
        'Error': m.error_message || ''
      }))

      const ws = XLSX.utils.json_to_sheet(exportData)
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'SMS_Report')
      const today = new Date().toISOString().slice(0, 10)
      XLSX.writeFile(wb, `sms_report_${today}.xlsx`)
      notify('SMS report exported as Excel (.xlsx) successfully!')
    } catch (err) {
      notify('Export error: ' + err.message)
    }
  }

  const getStatusBadge = (status, errorMsg) => {
    const s = String(status || 'QUEUED').toUpperCase()
    if (s === 'DELIVERED') {
      return <span className="badge delivered" style={{ background: '#dcfce7', color: '#15803d', fontWeight: 700 }}>✓ Delivered</span>
    }
    if (s === 'SENT') {
      return <span className="badge" style={{ background: '#e0f2fe', color: '#0369a1', fontWeight: 700 }}>✈ Sent</span>
    }
    if (s === 'DISPATCHED_TO_PHONE' || s === 'QUEUED' || s === 'QUEUED_OFFLINE') {
      return <span className="badge pending" style={{ background: '#fef3c7', color: '#b45309', fontWeight: 700 }}>⏳ Queued</span>
    }
    if (s === 'FAILED') {
      return <span className="badge failed" title={errorMsg || 'Failed'} style={{ background: '#fee2e2', color: '#b91c1c', fontWeight: 700 }}>✕ Failed</span>
    }
    return <span className="badge pending">{s}</span>
  }

  return (
    <div className="content">
      {/* Hero Header */}
      <div className="hero">
        <div>
          <span className="eyebrow">OUTGOING SMS REPORTS &amp; DAILY SIM COUNTER</span>
          <h1>Sent SMS Reports</h1>
          <p>Panel aur API se bheje gaye sabhi SMS ka report aur har SIM ka daily counter (Daily 12:00 AM reset)</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={() => loadData(true)}>
            ↻ Refresh
          </button>
          <button type="button" className="btn primary" onClick={exportReport}>
            ⇩ Download Excel
          </button>
        </div>
      </div>

      {/* Daily SIM Send Counter Card */}
      <article className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <div>
            <h3>📊 Daily SIM Send Counter {dateIst ? `(${dateIst})` : ''}</h3>
            <p>Har connected mobile ke har SIM par daily maximum {dailyLimitPerSim} SMS limit hai (raat 12:00 baje automatic reset)</p>
          </div>
          <span className="badge success">🕛 Resets Daily 12:00 AM</span>
        </div>
        <div className="card-body">
          {simCounters.length === 0 ? (
            <div style={{ color: '#64748b', fontSize: 13 }}>
              Abhi koi mobile device paired nahi hai. QR scan karne ke baad har SIM ka daily counter yahan dikhega.
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 14 }}>
              {simCounters.map(dev => {
                const s1Pct = Math.min(100, Math.round((dev.sim1Count / dev.sim1Limit) * 100))
                const s2Pct = Math.min(100, Math.round((dev.sim2Count / dev.sim2Limit) * 100))
                return (
                  <div key={dev.deviceId} style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 12, padding: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <strong style={{ fontSize: 14, color: '#0f172a' }}>📱 {dev.deviceName}</strong>
                      <span className={`badge ${dev.isOnline ? 'delivered' : 'pending'}`} style={{ fontSize: 11 }}>
                        {dev.isOnline ? 'Online' : 'Offline'}
                      </span>
                    </div>

                    {/* SIM 1 */}
                    <div style={{ marginBottom: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                        <span style={{ fontWeight: 700, color: '#334155' }}>SIM 1 ({dev.sim1Carrier})</span>
                        <span style={{ fontWeight: 800, color: dev.sim1Count >= dev.sim1Limit ? '#dc2626' : '#0284c7' }}>
                          {dev.sim1Count} / {dev.sim1Limit} {dev.sim1Count >= dev.sim1Limit ? '· Limit Full' : ''}
                        </span>
                      </div>
                      <div style={{ height: 7, background: '#e2e8f0', borderRadius: 99, overflow: 'hidden' }}>
                        <div style={{ width: `${s1Pct}%`, height: '100%', background: dev.sim1Count >= dev.sim1Limit ? '#ef4444' : '#0284c7' }} />
                      </div>
                    </div>

                    {/* SIM 2 */}
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                        <span style={{ fontWeight: 700, color: '#334155' }}>SIM 2 ({dev.sim2Carrier})</span>
                        <span style={{ fontWeight: 800, color: dev.sim2Count >= dev.sim2Limit ? '#dc2626' : '#059669' }}>
                          {dev.sim2Count} / {dev.sim2Limit} {dev.sim2Count >= dev.sim2Limit ? '· Limit Full' : ''}
                        </span>
                      </div>
                      <div style={{ height: 7, background: '#e2e8f0', borderRadius: 99, overflow: 'hidden' }}>
                        <div style={{ width: `${s2Pct}%`, height: '100%', background: dev.sim2Count >= dev.sim2Limit ? '#ef4444' : '#10b981' }} />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </article>

      {/* Filter Card */}
      <article className="card filter-card">
        <div className="card-head filter-head">
          <div>
            <h3>Filter Sent SMS Reports</h3>
            <p>Panel ya API se bheje gaye SMS ko date, recipient mobile, SIM slot aur status se filter karein.</p>
          </div>
          <div className="filter-inline">
            <div className="filter-field inline-reset">
              <label>RESET</label>
              <button className="filter-clear" type="button" onClick={resetFilters}>
                ↻ Reset
              </button>
            </div>
          </div>
        </div>

        <div className="filter-grid">
          {/* SL NO / Page Size */}
          <div className="filter-field">
            <label>SL NO</label>
            <select
              className="select"
              value={pageSize}
              onChange={e => {
                setPageSize(e.target.value)
                setCurrentPage(1)
              }}
            >
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="500">500</option>
              <option value="All">All</option>
            </select>
          </div>

          {/* From Date */}
          <div className="filter-field date-field">
            <label>FROM DATE</label>
            <div className="date-wrap">
              <input
                className="input date-text"
                type="text"
                placeholder="DD-MM-YYYY"
                value={fromDate}
                onChange={e => setFromDate(e.target.value)}
              />
              <button
                className="date-picker"
                type="button"
                onClick={() => fromDateRef.current?.showPicker ? fromDateRef.current.showPicker() : fromDateRef.current?.focus()}
              >
                ▣
              </button>
              <input
                ref={fromDateRef}
                className="native-date"
                type="date"
                value=""
                onChange={e => {
                  if (e.target.value) {
                    const [y, m, d] = e.target.value.split('-')
                    setFromDate(`${d}-${m}-${y}`)
                  }
                }}
                tabIndex={-1}
              />
            </div>
          </div>

          {/* To Date */}
          <div className="filter-field date-field">
            <label>TO DATE</label>
            <div className="date-wrap">
              <input
                className="input date-text"
                type="text"
                placeholder="DD-MM-YYYY"
                value={toDate}
                onChange={e => setToDate(e.target.value)}
              />
              <button
                className="date-picker"
                type="button"
                onClick={() => toDateRef.current?.showPicker ? toDateRef.current.showPicker() : toDateRef.current?.focus()}
              >
                ▣
              </button>
              <input
                ref={toDateRef}
                className="native-date"
                type="date"
                value=""
                onChange={e => {
                  if (e.target.value) {
                    const [y, m, d] = e.target.value.split('-')
                    setToDate(`${d}-${m}-${y}`)
                  }
                }}
                tabIndex={-1}
              />
            </div>
          </div>

          {/* Recipient Number */}
          <div className="filter-field">
            <label>RECIPIENT MOBILE</label>
            <input
              className="input"
              type="text"
              placeholder="e.g. 9876543210"
              value={senderFilter}
              onChange={e => {
                setSenderFilter(e.target.value)
                setCurrentPage(1)
              }}
            />
          </div>

          {/* SIM Slot */}
          <div className="filter-field">
            <label>SIM SLOT</label>
            <select
              className="select"
              value={simFilter}
              onChange={e => {
                setSimFilter(e.target.value)
                setCurrentPage(1)
              }}
            >
              <option value="all">All SIM Slots</option>
              <option value="1">SIM 1</option>
              <option value="2">SIM 2</option>
            </select>
          </div>

          {/* Delivery Status */}
          <div className="filter-field status-field">
            <label>STATUS</label>
            <select
              className="select"
              value={statusFilter}
              onChange={e => {
                setStatusFilter(e.target.value)
                setCurrentPage(1)
              }}
            >
              <option value="all">All Statuses</option>
              <option value="QUEUED">Queued</option>
              <option value="SENT">Sent</option>
              <option value="DELIVERED">Delivered</option>
              <option value="FAILED">Failed</option>
            </select>
          </div>

          {/* Search Text */}
          <div className="filter-field message-field">
            <label>MESSAGE SEARCH</label>
            <input
              className="input"
              type="search"
              placeholder="Search SMS text content..."
              value={searchMsg}
              onChange={e => {
                setSearchMsg(e.target.value)
                setCurrentPage(1)
              }}
            />
          </div>
        </div>
      </article>

      {/* Table Card */}
      <article className="card table-card">
        <div className="card-head compact-card-head">
          <div>
            <h3>📱 SMS Messages Table</h3>
            <p>Showing {filteredMessages.length} total messages matching filter criteria</p>
          </div>
          <div className="table-actions">
            <button type="button" className="export-link" onClick={exportReport}>
              Download Excel ⤓
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table className="table reports-table" style={{ width: '100%', tableLayout: 'auto' }}>
            <thead>
              <tr>
                <th style={{ width: 60, textAlign: 'center' }}>SL NO</th>
                <th style={{ width: 140 }}>RECIPIENT</th>
                <th style={{ width: 140 }}>DEVICE</th>
                <th style={{ width: 80, textAlign: 'center' }}>SIM</th>
                <th>MESSAGE TEXT</th>
                <th style={{ width: 160 }}>SENT AT (IST)</th>
                <th style={{ width: 110 }}>STATUS</th>
                <th style={{ width: 70, textAlign: 'center' }}>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan="8" style={{ textAlign: 'center', padding: '30px', color: '#64748b' }}>
                    Loading SMS reports...
                  </td>
                </tr>
              ) : paginatedMessages.length === 0 ? (
                <tr>
                  <td colSpan="8" style={{ textAlign: 'center', padding: '30px', color: '#64748b' }}>
                    No sent SMS records found yet.
                  </td>
                </tr>
              ) : (
                paginatedMessages.map((m, idx) => (
                  <tr key={m.id || idx}>
                    <td style={{ textAlign: 'center', fontWeight: 700, color: '#64748b' }}>
                      {(safeCurrentPage - 1) * effPageSize + idx + 1}
                    </td>
                    <td>
                      <strong style={{ color: '#0f172a', fontSize: 13 }}>{m.recipient || 'Unknown'}</strong>
                    </td>
                    <td style={{ fontSize: 12, color: '#475569' }}>
                      {m.device_name || m.device_id || 'Android'}
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <span className="badge" style={{ background: '#f1f5f9', color: '#475569', fontSize: 11 }}>
                        SIM {Number(m.sim_slot || 1)}
                      </span>
                    </td>
                    <td style={{ maxWidth: 340 }}>
                      <div 
                        style={{ 
                          whiteSpace: 'nowrap', 
                          overflow: 'hidden', 
                          textOverflow: 'ellipsis',
                          fontSize: 13,
                          color: '#334155'
                        }}
                        title={m.message}
                      >
                        {m.message || '—'}
                      </div>
                    </td>
                    <td style={{ fontSize: 12, color: '#64748b', whiteSpace: 'nowrap' }}>
                      {m.created_at_ist || formatDateTime(m.created_at)}
                    </td>
                    <td>
                      {getStatusBadge(m.status, m.error_message)}
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <button
                        type="button"
                        className="btn"
                        style={{ padding: '3px 8px', fontSize: 11 }}
                        onClick={() => setSelectedSms(m)}
                      >
                        View
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        {totalPages > 1 && (
          <div className="pagination-bar" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 18px', borderTop: '1px solid #e2e8f0' }}>
            <span style={{ fontSize: 12, color: '#64748b' }}>
              Page {safeCurrentPage} of {totalPages} ({filteredMessages.length} total records)
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="btn"
                disabled={safeCurrentPage <= 1}
                onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                ‹ Prev
              </button>
              <button
                type="button"
                className="btn"
                disabled={safeCurrentPage >= totalPages}
                onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                style={{ padding: '4px 10px', fontSize: 12 }}
              >
                Next ›
              </button>
            </div>
          </div>
        )}
      </article>

      {/* View SMS Detail Modal */}
      {selectedSms && (
        <div className="modal-overlay" onClick={() => setSelectedSms(null)}>
          <div className="modal-content-card" onClick={e => e.stopPropagation()} style={{ maxWidth: 500 }}>
            <div className="modal-header">
              <h3>📱 SMS Message Details</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSelectedSms(null)}
                style={{ border: 'none', background: 'transparent' }}
              >
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ background: '#f8fafc', padding: 14, borderRadius: 10, border: '1px solid #e2e8f0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                  <div>
                    <small style={{ color: '#64748b', fontSize: 11, fontWeight: 700 }}>RECIPIENT</small>
                    <div style={{ fontSize: 15, fontWeight: 800, color: '#0f172a' }}>{selectedSms.recipient}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <small style={{ color: '#64748b', fontSize: 11, fontWeight: 700 }}>SIM SLOT</small>
                    <div style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>SIM {Number(selectedSms.sim_slot || 1)}</div>
                  </div>
                </div>

                <div style={{ marginBottom: 8 }}>
                  <small style={{ color: '#64748b', fontSize: 11, fontWeight: 700 }}>SENT AT (IST)</small>
                  <div style={{ fontSize: 13, color: '#1e293b' }}>{selectedSms.created_at_ist || formatDateTime(selectedSms.created_at)}</div>
                </div>

                <div>
                  <small style={{ color: '#64748b', fontSize: 11, fontWeight: 700 }}>DELIVERY STATUS</small>
                  <div style={{ marginTop: 2 }}>{getStatusBadge(selectedSms.status, selectedSms.error_message)}</div>
                </div>
              </div>

              <div>
                <strong style={{ fontSize: 12, color: '#475569', display: 'block', marginBottom: 4 }}>Full Message Body:</strong>
                <div style={{ background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: 12, fontSize: 14, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: '#0f172a' }}>
                  {selectedSms.message}
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setSelectedSms(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
