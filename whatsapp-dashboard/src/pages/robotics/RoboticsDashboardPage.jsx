import React, { useRef, useState } from 'react'
import { useAuth } from '../../context/AuthContext'
import { api } from '../../services/api'

const SAMPLE_OPERATORS_UI = [
  { name: 'Airtel', type: 'Prepaid / Postpaid', txns: 0, amount: '0.00', failedPending: '0 / 0', commission: '0.00', rate: '0.0%' },
  { name: 'Jio', type: 'Prepaid', txns: 0, amount: '0.00', failedPending: '0 / 0', commission: '0.00', rate: '0.0%' },
  { name: 'Vi', type: 'Prepaid / Postpaid', txns: 0, amount: '0.00', failedPending: '0 / 0', commission: '0.00', rate: '0.0%' },
  { name: 'BSNL', type: 'Prepaid Top-up / STV', txns: 0, amount: '0.00', failedPending: '0 / 0', commission: '0.00', rate: '0.0%' },
  { name: 'DTH (Tata Play / Airtel / Dish / Sun)', type: 'DTH Recharge', txns: 0, amount: '0.00', failedPending: '0 / 0', commission: '0.00', rate: '0.0%' }
]

export default function RoboticsDashboardPage() {
  const { isAdmin, companySettings, updateCompanySettings, notify } = useAuth()
  const fileInputRef = useRef(null)
  const [uploadingBanner, setUploadingBanner] = useState(false)

  const bannerUrl = companySettings?.roboticsBannerUrl || ''

  const handleBannerFileChange = async (file) => {
    if (!file) return
    if (file.size > 8 * 1024 * 1024) {
      notify('Banner image size must be under 8MB', 'error')
      return
    }
    const reader = new FileReader()
    reader.onload = async (ev) => {
      const dataUrl = ev.target?.result
      if (!dataUrl) return
      setUploadingBanner(true)
      try {
        const res = await api('/api/admin/robotics/banner', {
          method: 'POST',
          body: JSON.stringify({ roboticsBannerUrl: dataUrl })
        })
        if (res?.success) {
          if (updateCompanySettings) {
            updateCompanySettings({ ...(companySettings || {}), roboticsBannerUrl: dataUrl })
          }
          notify('Robotics Banner सफलतापूर्वक अपलोड हो गया!')
        } else {
          notify(res?.message || 'Banner upload failed')
        }
      } catch (err) {
        notify('Banner upload error: ' + (err.message || err))
      } finally {
        setUploadingBanner(false)
      }
    }
    reader.readAsDataURL(file)
  }

  const handleRemoveBanner = async () => {
    setUploadingBanner(true)
    try {
      const res = await api('/api/admin/robotics/banner', {
        method: 'POST',
        body: JSON.stringify({ roboticsBannerUrl: '' })
      })
      if (res?.success) {
        if (updateCompanySettings) {
          updateCompanySettings({ ...(companySettings || {}), roboticsBannerUrl: '' })
        }
        notify('Robotics Banner हटा दिया गया है।')
      }
    } catch (err) {
      notify('Remove failed: ' + (err.message || err))
    } finally {
      setUploadingBanner(false)
    }
  }

  return (
    <div className="content">
      {/* Center Top Admin-Uploaded Banner Section */}
      <div
        className="card"
        style={{
          marginBottom: 22,
          borderRadius: 18,
          overflow: 'hidden',
          border: '1.5px solid rgba(13, 148, 136, 0.22)',
          background: 'linear-gradient(135deg, #ffffff, #f0fdfa)'
        }}
      >
        <div
          style={{
            padding: bannerUrl ? '14px 18px' : '22px 24px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            position: 'relative',
            minHeight: bannerUrl ? 170 : 138
          }}
        >
          {isAdmin && (
            <div style={{ position: 'absolute', top: 12, right: 14, display: 'flex', gap: 8, zIndex: 2 }}>
              <input
                type="file"
                ref={fileInputRef}
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleBannerFileChange(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              <button
                type="button"
                className="btn primary"
                disabled={uploadingBanner}
                onClick={() => fileInputRef.current?.click()}
                style={{ padding: '7px 14px', fontSize: 12, borderRadius: 10 }}
              >
                {uploadingBanner ? 'Uploading…' : bannerUrl ? '🖼️ Change Banner' : '📤 Upload Banner (Admin)'}
              </button>
              {bannerUrl && (
                <button
                  type="button"
                  className="btn"
                  disabled={uploadingBanner}
                  onClick={handleRemoveBanner}
                  style={{ padding: '7px 12px', fontSize: 12, borderRadius: 10, color: '#dc2626' }}
                >
                  ✕ Remove
                </button>
              )}
            </div>
          )}

          {bannerUrl ? (
            <img
              src={bannerUrl}
              alt="Robotics Promotional Banner"
              style={{
                maxWidth: '100%',
                maxHeight: 240,
                width: 'auto',
                objectFit: 'contain',
                borderRadius: 12,
                display: 'block',
                margin: '0 auto',
                boxShadow: '0 8px 22px rgba(13, 148, 136, 0.14)'
              }}
            />
          ) : (
            <div style={{ maxWidth: 560, padding: '8px 12px' }}>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 12px',
                  borderRadius: 999,
                  background: '#ccfbf1',
                  color: '#0f766e',
                  fontSize: 11,
                  fontWeight: 800,
                  marginBottom: 8
                }}
              >
                🤖 ROBOTICS CENTER BANNER
              </div>
              <h3 style={{ margin: '0 0 4px', fontSize: 17, fontWeight: 800, color: '#134e4a' }}>
                Admin Banner Display Area (Center Top)
              </h3>
              <p style={{ margin: 0, fontSize: 12.5, color: '#4b7b76' }}>
                {isAdmin
                  ? 'ऊपर दाईं ओर "Upload Banner (Admin)" बटन या Settings → Company से सेंटर बैनर अपलोड करें।'
                  : 'यहाँ एडमिन द्वारा अपलोड किया गया मुख्य बैनर दिखाई देगा।'}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Top 4 Summary Cards: TODAY SALE, TODAY PURCHASE, TOTAL STOCK, PLAN VALIDITY */}
      <div className="grid4" style={{ marginBottom: 22 }}>
        <div className="stat">
          <small style={{ fontWeight: 700, letterSpacing: '.5px' }}>TODAY SALE</small>
          <strong style={{ color: '#0f766e' }}>₹0.00</strong>
          <span>0 Transactions Today</span>
        </div>

        <div className="stat">
          <small style={{ fontWeight: 700, letterSpacing: '.5px' }}>TODAY PURCHASE</small>
          <strong style={{ color: '#0369a1' }}>₹0.00</strong>
          <span>0 Stock Purchases Today</span>
        </div>

        <div className="stat">
          <small style={{ fontWeight: 700, letterSpacing: '.5px' }}>TOTAL STOCK</small>
          <strong style={{ color: '#047857' }}>₹0.00</strong>
          <span>Combined Lapu Balance</span>
        </div>

        <div className="stat">
          <small style={{ fontWeight: 700, letterSpacing: '.5px' }}>PLAN VALIDITY</small>
          <strong style={{ color: '#0d9488' }}>Preview UI</strong>
          <span>Validity &amp; Expiry Status</span>
        </div>
      </div>

      {/* OPE WISE SALE REPORT */}
      <div className="card" style={{ borderRadius: 18 }}>
        <div className="card-head">
          <div>
            <h3 style={{ color: '#134e4a' }}>📊 OPE WISE SALE REPORT</h3>
            <p>ऑपरेटर के अनुसार आज की बिक्री, सफल लेन-देन और कमीशन का सारांश (लाइव डेटा कनेक्ट होने पर यहाँ रियल आँकड़े दिखेंगे)</p>
          </div>
          <span
            className="badge"
            style={{
              background: '#ccfbf1',
              color: '#0f766e',
              borderColor: '#99f6e4',
              fontWeight: 800,
              fontSize: 11
            }}
          >
            UI Layout Ready
          </span>
        </div>

        <div className="card-body" style={{ padding: 0 }}>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Operator Name</th>
                  <th>Service Type</th>
                  <th>Total Txns</th>
                  <th>Success Amount</th>
                  <th>Pending / Failed</th>
                  <th>Commission</th>
                  <th>Success %</th>
                </tr>
              </thead>
              <tbody>
                {SAMPLE_OPERATORS_UI.map((op) => (
                  <tr key={op.name}>
                    <td>
                      <strong style={{ color: '#134e4a', fontSize: 12.5 }}>{op.name}</strong>
                    </td>
                    <td style={{ color: '#4b7b76', fontSize: 12 }}>{op.type}</td>
                    <td style={{ fontWeight: 700, fontSize: 12.5 }}>{op.txns}</td>
                    <td style={{ fontWeight: 800, color: '#0f766e', fontSize: 12.5 }}>₹{op.amount}</td>
                    <td style={{ color: '#64748b', fontSize: 12 }}>{op.failedPending}</td>
                    <td style={{ fontWeight: 700, color: '#047857', fontSize: 12.5 }}>₹{op.commission}</td>
                    <td>
                      <span
                        className="badge"
                        style={{
                          background: '#f0fdfa',
                          color: '#0d9488',
                          borderColor: '#99f6e4',
                          fontWeight: 700,
                          fontSize: 11
                        }}
                      >
                        {op.rate}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
