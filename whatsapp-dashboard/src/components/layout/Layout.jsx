import React, { useEffect } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import Toast from '../common/Toast'
import Navbar from './Navbar'
import Sidebar from './Sidebar'
import EmailPromptModal from '../modals/EmailPromptModal'

export function Layout() {
  const { sidebarOpen, setSidebarOpen, sidebarCollapsed, toast, error, setError, companySettings, isAdmin } = useAuth()
  const location = useLocation()

  const isSmsActive = location.pathname.startsWith('/sms') || location.pathname.startsWith('/services/mobile-sms')
  const isPlanApiActive = location.pathname.startsWith('/plans') || location.pathname.startsWith('/services/plan-api') || location.pathname === '/plan-api'
  const isGstActive = location.pathname.startsWith('/gst') || location.pathname.startsWith('/services/gst')
  const isRoboticsActive = location.pathname.startsWith('/robotics') || location.pathname.startsWith('/services/robotics')
  const isVoiceActive = location.pathname.startsWith('/voice') || location.pathname.startsWith('/services/voice')
  const isAdminRoute = location.pathname.startsWith('/admin') || location.pathname.startsWith('/payment')

  // Clear previous page errors on route transition so errors don't follow user across pages
  useEffect(() => {
    setError('')
  }, [location.pathname, setError])

  return (
    <div className={`app ${sidebarOpen ? 'sidebar-open' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${isAdminRoute ? 'theme-admin' : ''} ${isSmsActive ? 'theme-sms' : ''} ${isPlanApiActive ? 'theme-plan-api' : ''} ${isGstActive ? 'theme-gst' : ''} ${isRoboticsActive ? 'theme-robotics' : ''} ${isVoiceActive ? 'theme-voice' : ''}`}>
      {sidebarOpen && (
        <div 
          className="sidebar-backdrop" 
          onClick={() => setSidebarOpen(false)} 
          aria-hidden="true" 
        />
      )}
      <Sidebar />
      <main className="main">
        <Navbar />
        <Toast toast={toast} error={error} onClearError={() => setError('')} />
        <EmailPromptModal />
        <Outlet />
        <footer className="footer">
          © 2026 {companySettings?.companyName || "WhatsApp Automation"} · All rights reserved.
        </footer>
      </main>
    </div>
  )
}

export default Layout
