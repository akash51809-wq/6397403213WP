import React, { useEffect, useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import api from '../../services/api'
import '../../styles/login.css'

export function LoginPage({ initialMode }) {
  const { handleLogin, companySettings, loadCompanySettings } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  // Mode: 'login' | 'signup' | 'forgot'
  const isSignupPath = location.pathname === '/signup' || initialMode === 'signup'
  const [mode, setMode] = useState(isSignupPath ? 'signup' : 'login')

  // Sign In Form States
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [rememberMe, setRememberMe] = useState(true)
  const [loginLoading, setLoginLoading] = useState(false)
  const [loginError, setLoginError] = useState('')

  // Sign Up Form States (WhatsApp OTP Flow)
  const [signupMobile, setSignupMobile] = useState('')
  const [signupOtp, setSignupOtp] = useState('')
  const [signupStep, setSignupStep] = useState(1) // 1: Mobile, 2: OTP, 3: Success
  const [signupLoading, setSignupLoading] = useState(false)
  const [signupMsg, setSignupMsg] = useState({ text: '', type: '' }) // type: 'ok' | 'err'
  const [signupServices, setSignupServices] = useState({
    whatsapp: true,
    sms: true,
    plan: true,
    gst: true
  })
  const [demoConfig, setDemoConfig] = useState(null)

  // Forgot Password Form States (WhatsApp OTP Flow)
  const [forgotMobile, setForgotMobile] = useState('')
  const [forgotOtp, setForgotOtp] = useState('')
  const [forgotNewPassword, setForgotNewPassword] = useState('')
  const [forgotStep, setForgotStep] = useState(1) // 1: Mobile, 2: OTP + New Password, 3: Success
  const [forgotLoading, setForgotLoading] = useState(false)
  const [forgotMsg, setForgotMsg] = useState({ text: '', type: '' })

  useEffect(() => {
    if (loadCompanySettings) {
      loadCompanySettings()
    }
  }, [loadCompanySettings])

  useEffect(() => {
    fetch('/api/demo/config')
      .then(r => r.json())
      .then(d => {
        if (d?.success && d.config) {
          setDemoConfig(d.config)
          setSignupServices(prev => ({
            whatsapp: d.config.whatsapp?.enabled !== false ? prev.whatsapp : false,
            sms: d.config.sms?.enabled !== false ? prev.sms : false,
            plan: d.config.plan?.enabled !== false ? prev.plan : false,
            gst: d.config.gst?.enabled !== false ? prev.gst : false
          }))
        }
      })
      .catch(() => {})
  }, [])

  // Sync mode if URL changes
  useEffect(() => {
    if (location.pathname === '/signup') {
      setMode('signup')
    } else if (location.pathname === '/login') {
      setMode('login')
    }
  }, [location.pathname])

  // ── Handle Forgot Password: Step 1 (Request OTP) ──
  const handleForgotRequestOtp = async (e) => {
    e?.preventDefault()
    const cleanMobile = forgotMobile.replace(/\D/g, '')
    if (!/^\d{10}$/.test(cleanMobile)) {
      return setForgotMsg({ text: 'कृपया 10 अंकों का मान्य मोबाइल नंबर दर्ज करें।', type: 'err' })
    }
    setForgotLoading(true)
    setForgotMsg({ text: '', type: '' })
    try {
      const res = await fetch('/api/auth/forgot-password/request-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: cleanMobile })
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'OTP नहीं भेजा जा सका।')
      }
      setForgotStep(2)
      setForgotMsg({ text: `OTP आपके WhatsApp नंबर (+91 ${cleanMobile}) पर भेज दिया गया है।`, type: 'ok' })
    } catch (err) {
      setForgotMsg({ text: err.message || 'OTP request failed.', type: 'err' })
    } finally {
      setForgotLoading(false)
    }
  }

  // ── Handle Forgot Password: Step 2 (Verify OTP & Reset) ──
  const handleForgotVerifyOtp = async (e) => {
    e?.preventDefault()
    const cleanMobile = forgotMobile.replace(/\D/g, '')
    const cleanOtp = forgotOtp.replace(/\D/g, '')
    if (!/^\d{6}$/.test(cleanOtp)) {
      return setForgotMsg({ text: 'कृपया 6 अंकों का OTP दर्ज करें।', type: 'err' })
    }
    if (!forgotNewPassword || forgotNewPassword.length < 4) {
      return setForgotMsg({ text: 'नया पासवर्ड कम से कम 4 अक्षरों का होना चाहिए।', type: 'err' })
    }
    setForgotLoading(true)
    setForgotMsg({ text: '', type: '' })
    try {
      const res = await fetch('/api/auth/forgot-password/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: cleanMobile, otp: cleanOtp, newPassword: forgotNewPassword })
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Verification failed.')
      }
      setForgotStep(3)
      setForgotMsg({ text: 'पासवर्ड सफलतापूर्वक बदल दिया गया है!', type: 'ok' })
    } catch (err) {
      setForgotMsg({ text: err.message || 'Reset failed.', type: 'err' })
    } finally {
      setForgotLoading(false)
    }
  }

  // ── Handle Sign In ──
  const handleSignInSubmit = async (e) => {
    e.preventDefault()
    if (!username.trim() || !password) {
      return setLoginError('Please enter both Username/Mobile and Password.')
    }
    setLoginLoading(true)
    setLoginError('')
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: username.trim(), password })
      })
      if (data.success) {
        handleLogin(data.user.token, data.user)
        navigate('/dashboard')
      } else {
        setLoginError(data.message || 'Login failed. Please check credentials.')
      }
    } catch (err) {
      setLoginError(err.message || 'Login failed. Please check credentials.')
    } finally {
      setLoginLoading(false)
    }
  }

  // ── Handle Sign Up: Step 1 (Request OTP) ──
  const handleRequestOtp = async (e) => {
    e?.preventDefault()
    const cleanMobile = signupMobile.replace(/\D/g, '')
    if (!/^\d{10}$/.test(cleanMobile)) {
      return setSignupMsg({ text: 'कृपया 10 अंकों का मान्य मोबाइल नंबर दर्ज करें।', type: 'err' })
    }
    setSignupLoading(true)
    setSignupMsg({ text: '', type: '' })
    try {
      const res = await fetch('/api/auth/signup/request-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: cleanMobile })
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'OTP नहीं भेजा जा सका।')
      }
      setSignupStep(2)
      setSignupMsg({ text: `OTP आपके WhatsApp नंबर (+91 ${cleanMobile}) पर भेज दिया गया है।`, type: 'ok' })
    } catch (err) {
      setSignupMsg({ text: err.message || 'OTP request failed.', type: 'err' })
    } finally {
      setSignupLoading(false)
    }
  }

  // ── Handle Sign Up: Step 2 (Verify OTP) ──
  const handleVerifyOtp = async (e) => {
    e?.preventDefault()
    const cleanMobile = signupMobile.replace(/\D/g, '')
    const cleanOtp = signupOtp.replace(/\D/g, '')
    if (!/^\d{6}$/.test(cleanOtp)) {
      return setSignupMsg({ text: 'कृपया 6 अंकों का OTP दर्ज करें।', type: 'err' })
    }
    setSignupLoading(true)
    setSignupMsg({ text: '', type: '' })
    try {
      const selectedServicesList = Object.keys(signupServices).filter(k => signupServices[k])
      const res = await fetch('/api/auth/signup/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          mobile: cleanMobile, 
          otp: cleanOtp,
          services: selectedServicesList
        })
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Verification failed.')
      }
      setSignupStep(3)
      setSignupMsg({ text: 'Account successfully created!', type: 'ok' })
    } catch (err) {
      setSignupMsg({ text: err.message || 'Verification failed.', type: 'err' })
    } finally {
      setSignupLoading(false)
    }
  }

  const brandName = companySettings?.companyName || 'WhatsApp Automation'
  const customBanner = companySettings?.bannerUrl

  return (
    <div className="login-page-root">
      <main className="auth-split-card">
        {/* ── LEFT COLUMN: Form ── */}
        <section className="auth-form-column">
          {/* Brand Lockup */}
          <div className="auth-brand-lockup">
            {companySettings?.logoUrl ? (
              <img
                src={companySettings.logoUrl}
                alt={brandName}
                className="auth-brand-logo"
              />
            ) : (
              <div className="auth-brand-icon-fallback">
                <span>⚡</span>
              </div>
            )}
            <span className="auth-brand-title">{brandName}</span>
          </div>

          {/* ── MODE 1: SIGN IN ── */}
          {mode === 'login' ? (
            <div>
              <div className="auth-header">
                <h1 className="auth-title">Sign in</h1>
                <p className="auth-subtitle">
                  Don't have an account?{' '}
                  <span
                    className="auth-subtitle-link"
                    onClick={() => {
                      setMode('signup')
                      setLoginError('')
                    }}
                  >
                    Create now
                  </span>
                </p>
              </div>

              {loginError && (
                <div className="auth-alert auth-alert-error">
                  {loginError}
                </div>
              )}

              <form onSubmit={handleSignInSubmit}>
                {/* Username or Mobile */}
                <div className="auth-form-group">
                  <label className="auth-label">E-mail or Username</label>
                  <div className="auth-input-container">
                    <input
                      type="text"
                      className="auth-input"
                      placeholder="Username / Mobile"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      autoFocus
                    />
                  </div>
                </div>

                {/* Password */}
                <div className="auth-form-group">
                  <label className="auth-label">Password</label>
                  <div className="auth-input-container">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input"
                      placeholder="Enter password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="auth-eye-btn"
                      onClick={() => setShowPassword(!showPassword)}
                      title={showPassword ? 'Hide Password' : 'Show Password'}
                    >
                      {showPassword ? (
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
                          <line x1="1" y1="1" x2="23" y2="23"></line>
                        </svg>
                      ) : (
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                          <circle cx="12" cy="12" r="3"></circle>
                        </svg>
                      )}
                    </button>
                  </div>
                </div>

                {/* Options Row */}
                <div className="auth-options-row">
                  <label className="auth-remember-label">
                    <input
                      type="checkbox"
                      className="auth-remember-checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                    />
                    <span>Remember me</span>
                  </label>
                  <span
                    className="auth-forgot-link"
                    onClick={() => {
                      setMode('forgot')
                      setForgotStep(1)
                      setForgotMobile(username.replace(/\D/g, ''))
                      setForgotOtp('')
                      setForgotNewPassword('')
                      setForgotMsg({ text: '', type: '' })
                    }}
                  >
                    Forgot Password?
                  </span>
                </div>

                {/* Submit Button */}
                <button
                  type="submit"
                  className="auth-submit-btn"
                  disabled={loginLoading}
                >
                  {loginLoading ? 'Signing in...' : 'Sign in'}
                </button>
              </form>
            </div>
          ) : mode === 'signup' ? (
            /* ── MODE 2: SIGN UP ── */
            <div>
              <div className="auth-header">
                <h1 className="auth-title">Create account</h1>
                <p className="auth-subtitle">
                  Already have an account?{' '}
                  <span
                    className="auth-subtitle-link"
                    onClick={() => {
                      setMode('login')
                      setSignupMsg({ text: '', type: '' })
                    }}
                  >
                    Sign in
                  </span>
                </p>
              </div>

              {signupMsg.text && (
                <div className={`auth-alert ${signupMsg.type === 'ok' ? 'auth-alert-success' : 'auth-alert-error'}`}>
                  {signupMsg.text}
                </div>
              )}

              {/* Step 1: Enter Mobile & Select Services */}
              {signupStep === 1 && (
                <form onSubmit={handleRequestOtp}>
                  <div className="auth-form-group">
                    <label className="auth-label">WhatsApp Mobile Number</label>
                    <div className="auth-input-container">
                      <span style={{ fontSize: 13, color: '#64748b', fontWeight: 600, marginRight: 8 }}>+91</span>
                      <input
                        type="tel"
                        inputMode="numeric"
                        maxLength="10"
                        className="auth-input"
                        placeholder="10-digit mobile number"
                        value={signupMobile}
                        onChange={(e) => setSignupMobile(e.target.value.replace(/\D/g, ''))}
                        autoFocus
                      />
                    </div>
                  </div>

                  {/* 4 Service Demo Selection Checkboxes */}
                  <div className="auth-form-group" style={{ marginTop: 14 }}>
                    <label className="auth-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                      <span>फ्री डेमो सर्विसेज चुनें (Select Services for Demo)</span>
                      <span style={{ fontSize: 11, color: '#0284c7', fontWeight: 700 }}>1 या अधिक चुनें</span>
                    </label>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      {[
                        { key: 'whatsapp', icon: '💬', name: 'WhatsApp', desc: 'Auto-reply, bulk msg, bot' },
                        { key: 'sms', icon: '📱', name: 'Mobile SMS', desc: 'Android Gateway, OTP' },
                        { key: 'plan', icon: '⚡', name: 'Plan API', desc: 'Operator & Circle Lookup' },
                        { key: 'gst', icon: '🏛️', name: 'GST+', desc: 'Taxpayer verification' }
                      ].map((item) => {
                        const srvCfg = demoConfig?.[item.key]
                        const isSrvEnabled = !srvCfg || srvCfg.enabled !== false
                        const checked = isSrvEnabled && Boolean(signupServices[item.key])
                        const dynamicInfo = srvCfg
                          ? `${srvCfg.hits ?? 0} Hits · ${srvCfg.validityMode === 'till_hits' ? 'Till Hits' : `${srvCfg.demoDays || 7}d`}${item.key === 'whatsapp' && srvCfg.devices ? ` · ${srvCfg.devices} Dev` : ''}`
                          : item.desc
                        return (
                          <div
                            key={item.key}
                            onClick={() => {
                              if (!isSrvEnabled) return
                              setSignupServices(prev => ({ ...prev, [item.key]: !prev[item.key] }))
                            }}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              padding: '8px 10px',
                              borderRadius: 10,
                              border: checked ? '1.5px solid #0284c7' : '1px solid #cbd5e1',
                              background: !isSrvEnabled ? '#f1f5f9' : (checked ? '#f0f9ff' : '#ffffff'),
                              opacity: !isSrvEnabled ? 0.6 : 1,
                              cursor: !isSrvEnabled ? 'not-allowed' : 'pointer',
                              transition: 'all 0.15s ease',
                              userSelect: 'none'
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!isSrvEnabled}
                              readOnly
                              style={{ accentColor: '#0284c7', width: 16, height: 16, cursor: !isSrvEnabled ? 'not-allowed' : 'pointer' }}
                            />
                            <span style={{ fontSize: 16 }}>{item.icon}</span>
                            <div style={{ lineHeight: 1.2 }}>
                              <div style={{ fontSize: 12.5, fontWeight: 700, color: checked ? '#0369a1' : '#1e293b' }}>
                                {item.name}
                              </div>
                              <div style={{ fontSize: 10, color: '#64748b' }}>
                                {isSrvEnabled ? dynamicInfo : 'Admin Disabled'}
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>

                    <div style={{ fontSize: 11.5, color: '#475569', marginTop: 8, lineHeight: 1.4, background: '#f8fafc', padding: '6px 10px', borderRadius: 8, border: '1px solid #e2e8f0' }}>
                      💡 <strong>सुझाव:</strong> जो सर्विस अभी नहीं चुनेंगे, बाद में डैशबोर्ड मेनू से केवल 1 बार <strong>Active Demo</strong> बटन से उसका फ्री डेमो ले सकेंगे।
                    </div>
                  </div>

                  <button
                    type="submit"
                    className="auth-submit-btn"
                    disabled={signupLoading}
                    style={{ marginTop: 10 }}
                  >
                    {signupLoading ? 'Sending OTP...' : 'Get OTP on WhatsApp'}
                  </button>
                </form>
              )}

              {/* Step 2: Verify OTP */}
              {signupStep === 2 && (
                <form onSubmit={handleVerifyOtp}>
                  <div className="auth-form-group">
                    <label className="auth-label">6-Digit OTP</label>
                    <div className="auth-input-container">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength="6"
                        className="auth-input"
                        placeholder="Enter 6-digit OTP"
                        value={signupOtp}
                        onChange={(e) => setSignupOtp(e.target.value.replace(/\D/g, ''))}
                        autoFocus
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    className="auth-submit-btn"
                    disabled={signupLoading}
                  >
                    {signupLoading ? 'Verifying...' : 'Verify & Create Account'}
                  </button>
                  <button
                    type="button"
                    className="auth-secondary-btn"
                    onClick={() => {
                      setSignupStep(1)
                      setSignupOtp('')
                      setSignupMsg({ text: '', type: '' })
                    }}
                  >
                    ← Change Mobile Number
                  </button>
                </form>
              )}

              {/* Step 3: Success Screen */}
              {signupStep === 3 && (
                <div>
                  <div className="auth-success-card">
                    <div className="auth-success-badge">✓</div>
                    <h3 className="auth-success-title">Account Created!</h3>
                    <p className="auth-success-desc">
                      Your Login ID is <strong className="auth-success-highlight">+91 {signupMobile}</strong>.
                    </p>
                    <p className="auth-success-desc">
                      For your security, your generated <strong>Password</strong> has been delivered directly to your WhatsApp.
                    </p>

                    <div style={{ marginTop: 12, marginBottom: 12, background: '#f8fafc', padding: '10px 14px', borderRadius: 10, border: '1px solid #e2e8f0', textAlign: 'left' }}>
                      <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', marginBottom: 6 }}>
                        🎁 एक्टिवेटेड फ्री डेमो:
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {Object.keys(signupServices).filter(k => signupServices[k]).length > 0 ? (
                          Object.keys(signupServices).filter(k => signupServices[k]).map(k => {
                            const names = { whatsapp: '💬 WhatsApp', sms: '📱 Mobile SMS', plan: '⚡ Plan API', gst: '🏛️ GST+' }
                            return (
                              <span key={k} style={{ fontSize: 11, background: '#dcfce7', color: '#166534', padding: '3px 8px', borderRadius: 6, fontWeight: 700 }}>
                                {names[k] || k} ✓
                              </span>
                            )
                          })
                        ) : (
                          <span style={{ fontSize: 11, color: '#64748b' }}>कोई डेमो नहीं चुना गया</span>
                        )}
                      </div>
                      {Object.keys(signupServices).some(k => !signupServices[k]) && (
                        <div style={{ fontSize: 11, color: '#475569', marginTop: 6 }}>
                          ⭐ बाकी सर्विसेज आप बाद में डैशबोर्ड में जाकर <strong>"Active Demo"</strong> बटन से 1 बार एक्टिवेट कर सकते हैं।
                        </div>
                      )}
                    </div>

                    <span className="auth-success-tip">
                      💬 Open WhatsApp, check your login details and sign in.
                    </span>
                  </div>
                  <button
                    type="button"
                    className="auth-submit-btn"
                    onClick={() => {
                      setUsername(signupMobile)
                      setMode('login')
                      setSignupStep(1)
                      setSignupOtp('')
                      setSignupMobile('')
                    }}
                  >
                    Proceed to Sign in →
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* ── MODE 3: FORGOT PASSWORD ── */
            <div>
              <div className="auth-header">
                <h1 className="auth-title">Reset Password</h1>
                <p className="auth-subtitle">
                  Remember your password?{' '}
                  <span
                    className="auth-subtitle-link"
                    onClick={() => {
                      setMode('login')
                      setForgotMsg({ text: '', type: '' })
                    }}
                  >
                    Sign in
                  </span>
                </p>
              </div>

              {forgotMsg.text && (
                <div className={`auth-alert ${forgotMsg.type === 'ok' ? 'auth-alert-success' : 'auth-alert-error'}`}>
                  {forgotMsg.text}
                </div>
              )}

              {/* Step 1: Mobile */}
              {forgotStep === 1 && (
                <form onSubmit={handleForgotRequestOtp}>
                  <div className="auth-form-group">
                    <label className="auth-label">Registered WhatsApp Number</label>
                    <div className="auth-input-container">
                      <span style={{ fontSize: 13, color: '#64748b', fontWeight: 600, marginRight: 8 }}>+91</span>
                      <input
                        type="tel"
                        inputMode="numeric"
                        maxLength="10"
                        className="auth-input"
                        placeholder="10-digit mobile number"
                        value={forgotMobile}
                        onChange={(e) => setForgotMobile(e.target.value.replace(/\D/g, ''))}
                        autoFocus
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    className="auth-submit-btn"
                    disabled={forgotLoading}
                  >
                    {forgotLoading ? 'Sending OTP...' : 'Send Reset OTP via WhatsApp'}
                  </button>
                </form>
              )}

              {/* Step 2: OTP + New Password */}
              {forgotStep === 2 && (
                <form onSubmit={handleForgotVerifyOtp}>
                  <div className="auth-form-group">
                    <label className="auth-label">6-Digit OTP</label>
                    <div className="auth-input-container">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength="6"
                        className="auth-input"
                        placeholder="Enter 6-digit OTP"
                        value={forgotOtp}
                        onChange={(e) => setForgotOtp(e.target.value.replace(/\D/g, ''))}
                        autoFocus
                      />
                    </div>
                  </div>

                  <div className="auth-form-group">
                    <label className="auth-label">New Password</label>
                    <div className="auth-input-container">
                      <input
                        type="password"
                        className="auth-input"
                        placeholder="Enter new password"
                        value={forgotNewPassword}
                        onChange={(e) => setForgotNewPassword(e.target.value)}
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    className="auth-submit-btn"
                    disabled={forgotLoading}
                  >
                    {forgotLoading ? 'Resetting Password...' : 'Verify & Set New Password'}
                  </button>
                  <button
                    type="button"
                    className="auth-secondary-btn"
                    onClick={() => {
                      setForgotStep(1)
                      setForgotOtp('')
                      setForgotMsg({ text: '', type: '' })
                    }}
                  >
                    ← Change Mobile Number
                  </button>
                </form>
              )}

              {/* Step 3: Success Screen */}
              {forgotStep === 3 && (
                <div>
                  <div className="auth-success-card">
                    <div className="auth-success-badge">✓</div>
                    <h3 className="auth-success-title">Password Reset Complete!</h3>
                    <p className="auth-success-desc">
                      Your password for <strong className="auth-success-highlight">+91 {forgotMobile}</strong> has been updated successfully.
                    </p>
                    <span className="auth-success-tip">
                      🔒 You can now login with your new password.
                    </span>
                  </div>
                  <button
                    type="button"
                    className="auth-submit-btn"
                    onClick={() => {
                      setUsername(forgotMobile)
                      setMode('login')
                      setForgotStep(1)
                      setForgotOtp('')
                      setForgotNewPassword('')
                      setForgotMobile('')
                    }}
                  >
                    Proceed to Sign in →
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* ── RIGHT COLUMN: Banner / Hero ── */}
        <section
          className={`auth-banner-column ${customBanner ? 'has-custom-banner' : ''}`}
          style={customBanner ? { backgroundImage: `url(${customBanner})` } : undefined}
        >
          {customBanner && <div className="auth-banner-overlay" />}
          {!customBanner && <div className="auth-banner-glow" />}

          {/* Top Support Pill */}
          <div className="auth-support-bar">
            <a
              href="#support"
              className="auth-support-pill"
              onClick={(e) => {
                e.preventDefault()
                alert(`Support & Help:\nPlease contact ${brandName} support team or administrator.`)
              }}
            >
              <span>🎧</span>
              <span>Support</span>
            </a>
          </div>

          {/* Middle Floating Card (Shown on default banner) */}
          {!customBanner && (
            <div className="auth-floating-card">
              <div className="auth-floating-text">
                <h3>Unified Multi-Service Portal</h3>
                <p>Scale WhatsApp automation, route high-speed Android SMS, query live Telecom Plans, and verify GSTIN Taxpayers all in one place.</p>
                <span className="auth-learn-btn">4-in-1 Platform</span>
              </div>
              <div className="auth-mock-graphic">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="mock-chip" />
                  <span className="mock-title">SLA 99.9%</span>
                </div>
                <div className="mock-number">•••• •••• ACTIVE</div>
                <div className="mock-badge">
                  <div className="mock-badge-dot" />
                  <span>Online &amp; Ready</span>
                </div>
              </div>
            </div>
          )}

          {/* Bottom Features & Carousel Dots */}
          <div className="auth-banner-footer">
            <h2>WhatsApp · SMS · Telecom · GST</h2>
            <p>
              High-speed REST APIs, encrypted PostgreSQL isolation, and 24/7 Render Keep-Alive infrastructure.
            </p>
            <div className="auth-slider-indicators">
              <div className="auth-indicator-pill" />
              <div className="auth-indicator-dot" />
            </div>
          </div>
        </section>
      </main>
    </div>
  )
}

export default LoginPage
