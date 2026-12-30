import React from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import Layout from '../components/layout/Layout'

// Page Components
import LandingPage from '../pages/home/LandingPage'
import LoginPage from '../pages/auth/LoginPage'
import DashboardPage from '../pages/dashboard/DashboardPage'
import DevicePage from '../pages/device/DevicePage'
import SendPage from '../pages/send/SendPage'
import GroupsPage from '../pages/groups/GroupsPage'
import IncomingPage from '../pages/incoming/IncomingPage'
import ReportsPage from '../pages/reports/ReportsPage'
import UsersPage from '../pages/admin/UsersPage'
import AdminPlansPage from '../pages/admin/AdminPlansPage'
import AdminManageDemoPage from '../pages/admin/AdminManageDemoPage'
import AdminPlanRequestsPage from '../pages/admin/AdminPlanRequestsPage'
import UserPlansPage from '../pages/subscription/UserPlansPage'
import ApiPage from '../pages/api/ApiPage'
import SettingsPage from '../pages/admin/SettingsPage'
import TemplatesPage from '../pages/templates/TemplatesPage'
import ContactsPage from '../pages/contacts/ContactsPage'

// SMS Gateway Pages
import SmsDashboardPage from '../pages/sms/SmsDashboardPage'
import SmsDevicesPage from '../pages/sms/SmsDevicesPage'
import SmsSendPage from '../pages/sms/SmsSendPage'
import SmsInboxPage from '../pages/sms/SmsInboxPage'
import SmsWebhookPage from '../pages/sms/SmsWebhookPage'
import SmsReportsPage from '../pages/sms/SmsReportsPage'
import SmsApiDocsPage from '../pages/sms/SmsApiDocsPage'
import SmsSettingsPage from '../pages/sms/SmsSettingsPage'

// Voice Call Gateway Pages
import VoiceDashboardPage from '../pages/voice/VoiceDashboardPage'
import VoiceDevicesPage from '../pages/voice/VoiceDevicesPage'
import VoiceCampaignPage from '../pages/voice/VoiceCampaignPage'
import VoiceReportsPage from '../pages/voice/VoiceReportsPage'
import VoiceSettingsPage from '../pages/voice/VoiceSettingsPage'
import VoiceApiDocsPage from '../pages/voice/VoiceApiDocsPage'

// Plan API Pages
import PlanDashboardPage from '../pages/plan/PlanDashboardPage'
import PlanLookupPage from '../pages/plan/PlanLookupPage'
import PlanBrowsePage from '../pages/plan/PlanBrowsePage'
import PlanRofferPage from '../pages/plan/PlanRofferPage'
import PlanDthPage from '../pages/plan/PlanDthPage'
import PlanRechargePage from '../pages/plan/PlanRechargePage'
import PlanApiDocsPage from '../pages/plan/PlanApiDocsPage'

// GST Verification Pages
import GstDashboardPage from '../pages/gst/GstDashboardPage'
import GstSearchPage from '../pages/gst/GstSearchPage'
import GstApiDocsPage from '../pages/gst/GstApiDocsPage'

// Robotics Pages
import RoboticsDashboardPage from '../pages/robotics/RoboticsDashboardPage'
import RoboticsSubPage from '../pages/robotics/RoboticsSubPage'

function ProtectedRoute({ children }) {
  const { login } = useAuth()
  if (!login) {
    return <Navigate to="/login" replace />
  }
  return children
}

function AdminRoute({ children }) {
  const { isAdmin } = useAuth()
  if (!isAdmin) {
    return <Navigate to="/dashboard" replace />
  }
  return children
}

function PublicOnlyRoute({ children }) {
  const { login } = useAuth()
  if (login) {
    return <Navigate to="/dashboard" replace />
  }
  return children
}

function RootRedirect() {
  const { login } = useAuth()
  return login ? <Navigate to="/dashboard" replace /> : <Navigate to="/" replace />
}

export default function AppRoutes() {
  return (
    <Routes>
      {/* Public Landing & Marketing */}
      <Route path="/" element={<LandingPage />} />
      <Route path="/home" element={<LandingPage />} />

      {/* Public Login Route */}
      <Route 
        path="/login" 
        element={
          <PublicOnlyRoute>
            <LoginPage initialMode="login" />
          </PublicOnlyRoute>
        } 
      />
      <Route 
        path="/signup" 
        element={
          <PublicOnlyRoute>
            <LoginPage initialMode="signup" />
          </PublicOnlyRoute>
        } 
      />

      {/* Main Shell (Protected) */}
      <Route
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route path="dashboard" element={<DashboardPage />} />
        <Route path="device" element={<DevicePage />} />
        <Route path="send" element={<SendPage />} />
        <Route path="groups" element={<GroupsPage />} />
        <Route path="incoming" element={<IncomingPage />} />
        <Route path="inbox" element={<Navigate to="/incoming" replace />} />
        <Route path="chat" element={<Navigate to="/incoming" replace />} />
        
        {/* Reports */}
        <Route path="report" element={<ReportsPage />} />
        <Route path="reports" element={<Navigate to="/report" replace />} />
        <Route path="msg-report" element={<Navigate to="/report" replace />} />

        {/* Campaigns & Templates & Contacts */}
        <Route path="campaigns" element={<Navigate to="/dashboard" replace />} />
        <Route path="templates" element={<TemplatesPage />} />
        <Route path="contacts" element={<ContactsPage />} />

        {/* User Pricing & Subscription */}
        <Route path="subscription" element={<UserPlansPage />} />

        {/* Mobile SMS Gateway Routes */}
        <Route path="sms" element={<Navigate to="/sms/dashboard" replace />} />
        <Route path="sms/dashboard" element={<SmsDashboardPage />} />
        <Route path="sms/devices" element={<SmsDevicesPage />} />
        <Route path="sms/send" element={<SmsSendPage />} />
        <Route path="sms/inbox" element={<SmsInboxPage />} />
        <Route path="sms/webhook" element={<SmsWebhookPage />} />
        <Route path="sms/reports" element={<SmsReportsPage />} />
        <Route path="sms/api-docs" element={<SmsApiDocsPage />} />
        <Route path="sms/settings" element={<SmsSettingsPage />} />
        <Route path="sms/api" element={<Navigate to="/sms/api-docs" replace />} />
        <Route path="sms-api" element={<Navigate to="/sms/api-docs" replace />} />

        {/* Additional Service Hub Dashboards */}
        <Route path="services/mobile-sms" element={<Navigate to="/sms/dashboard" replace />} />
        <Route path="mobile-sms" element={<Navigate to="/sms/dashboard" replace />} />

        {/* Voice Call Gateway Routes */}
        <Route path="voice" element={<Navigate to="/voice/dashboard" replace />} />
        <Route path="services/voice" element={<Navigate to="/voice/dashboard" replace />} />
        <Route path="voice/dashboard" element={<VoiceDashboardPage />} />
        <Route path="voice/devices" element={<VoiceDevicesPage />} />
        <Route path="voice/campaigns" element={<VoiceCampaignPage />} />
        <Route path="voice/reports" element={<VoiceReportsPage />} />
        <Route path="voice/settings" element={<VoiceSettingsPage />} />
        <Route path="voice/api-docs" element={<VoiceApiDocsPage />} />

        {/* Telecom Plan API Routes */}
        <Route path="plans" element={<Navigate to="/plans/dashboard" replace />} />
        <Route path="plans/dashboard" element={<PlanDashboardPage />} />
        <Route path="plans/lookup" element={<PlanLookupPage />} />
        <Route path="plans/browse" element={<PlanBrowsePage />} />
        <Route path="plans/roffer" element={<PlanRofferPage />} />
        <Route path="plans/dth" element={<PlanDthPage />} />
        <Route path="plans/recharge-status" element={<PlanRechargePage />} />
        <Route path="plans/recharge" element={<Navigate to="/plans/recharge-status" replace />} />
        <Route path="plans/last-recharge" element={<Navigate to="/plans/recharge-status" replace />} />
        <Route path="plans/recharge-check" element={<Navigate to="/plans/recharge-status" replace />} />
        <Route path="plans/api-docs" element={<PlanApiDocsPage />} />
        <Route path="plans/pricing" element={<Navigate to="/subscription?service=plan" replace />} />

        <Route path="services/plan-api" element={<Navigate to="/plans/dashboard" replace />} />
        <Route path="plan-api" element={<Navigate to="/plans/dashboard" replace />} />

        {/* GST Portal Routes */}
        <Route path="gst" element={<Navigate to="/gst/dashboard" replace />} />
        <Route path="gst/dashboard" element={<GstDashboardPage />} />
        <Route path="gst/search" element={<GstSearchPage />} />
        <Route path="gst/filings" element={<Navigate to="/gst/dashboard" replace />} />
        <Route path="gst/api-docs" element={<GstApiDocsPage />} />

        <Route path="services/gst" element={<Navigate to="/gst/dashboard" replace />} />
        <Route path="services/gst-api" element={<Navigate to="/gst/dashboard" replace />} />
        <Route path="gst-api" element={<Navigate to="/gst/dashboard" replace />} />

        {/* Robotics Suite Routes */}
        <Route path="robotics" element={<Navigate to="/robotics/dashboard" replace />} />
        <Route path="services/robotics" element={<Navigate to="/robotics/dashboard" replace />} />
        <Route path="robotics/dashboard" element={<RoboticsDashboardPage />} />

        {/* Robotics -> Lapu */}
        <Route path="robotics/lapu/add" element={<RoboticsSubPage section="LAPU" title="ADD LAPU" />} />
        <Route path="robotics/lapu/list" element={<RoboticsSubPage section="LAPU" title="LAPU LIST" />} />
        <Route path="robotics/lapu/bulk-add" element={<RoboticsSubPage section="LAPU" title="ADD LAPU IN BULK" />} />
        <Route path="robotics/lapu/bulk-modify" element={<RoboticsSubPage section="LAPU" title="BULK MODIFY" />} />
        <Route path="robotics/lapu/party-list" element={<RoboticsSubPage section="LAPU" title="PARTY LIST" />} />
        <Route path="robotics/lapu/add-party" element={<RoboticsSubPage section="LAPU" title="ADD PARTY" />} />

        {/* Robotics -> Report */}
        <Route path="robotics/report/recharge" element={<RoboticsSubPage section="REPORT" title="RECHARGE REPORT" />} />
        <Route path="robotics/report/live-recharge" element={<RoboticsSubPage section="REPORT" title="LIVE RECHARGE REPORT" />} />
        <Route path="robotics/report/pending" element={<RoboticsSubPage section="REPORT" title="PENDING REPORT" />} />
        <Route path="robotics/report/w2r" element={<RoboticsSubPage section="REPORT" title="W2R REPORT" />} />
        <Route path="robotics/report/purchase" element={<RoboticsSubPage section="REPORT" title="PURCHASE REPORT" />} />

        {/* Robotics -> Account */}
        <Route path="robotics/account/daybook" element={<RoboticsSubPage section="ACCOUNT" title="DAYBOOK" />} />
        <Route path="robotics/account/sales-report" element={<RoboticsSubPage section="ACCOUNT" title="SALES REPORT" />} />

        {/* Robotics -> Plans */}
        <Route path="robotics/plans/operator-plan" element={<RoboticsSubPage section="PLANS" title="OPERATOR PLAN" />} />
        <Route path="robotics/plans/active-plan" element={<RoboticsSubPage section="PLANS" title="ACTIVE PLAN" />} />
        <Route path="robotics/plans/purchase-report" element={<RoboticsSubPage section="PLANS" title="PLAN PURCHASE REPORT" />} />

        {/* Robotics -> Setting */}
        <Route path="robotics/setting/api-document" element={<RoboticsSubPage section="SETTING" title="API DOCUMENT" />} />
        <Route path="robotics/setting/add-ip" element={<RoboticsSubPage section="SETTING" title="ADD IP" />} />
        <Route path="robotics/setting/change-password" element={<RoboticsSubPage section="SETTING" title="CHANGE PASSWORD" />} />
        <Route path="robotics/setting/auto-password-change" element={<RoboticsSubPage section="SETTING" title="AUTO PASSWORD CHANGE ON/OFF" />} />
        <Route path="robotics/setting/id-toggle" element={<RoboticsSubPage section="SETTING" title="USERID/MOB NO/CUST ID ON-OFF" />} />
        <Route path="robotics/setting/language" element={<RoboticsSubPage section="SETTING" title="LANGUAGE" />} />
        <Route path="robotics/setting/login-history" element={<RoboticsSubPage section="SETTING" title="LOGIN HISTORY" />} />
        <Route path="robotics/setting/lapu-settings" element={<RoboticsSubPage section="SETTING" title="LAPU SETTINGS" />} />
        <Route path="robotics/setting/add-callback" element={<RoboticsSubPage section="SETTING" title="ADD CALLBACK" />} />

        {/* Admin Routes - /admin is Dashboard, /admin/users is User Management */}
        <Route 
          path="admin" 
          element={
            <AdminRoute>
              <DashboardPage />
            </AdminRoute>
          } 
        />
        <Route 
          path="admin/users" 
          element={
            <AdminRoute>
              <UsersPage />
            </AdminRoute>
          } 
        />
        <Route path="admin/user-management" element={<Navigate to="/admin/users" replace />} />
        <Route path="user" element={<Navigate to="/admin/users" replace />} />
        <Route path="users" element={<Navigate to="/admin/users" replace />} />
        
        <Route 
          path="admin/plans" 
          element={
            <AdminRoute>
              <AdminPlansPage />
            </AdminRoute>
          } 
        />

        <Route 
          path="admin/demo-plan" 
          element={
            <AdminRoute>
              <AdminManageDemoPage />
            </AdminRoute>
          } 
        />
        <Route path="admin/manage-demo" element={<Navigate to="/admin/demo-plan" replace />} />

        <Route 
          path="payment/daybook" 
          element={
            <AdminRoute>
              <AdminPlanRequestsPage />
            </AdminRoute>
          } 
        />
        <Route path="admin/plan-requests" element={<Navigate to="/payment/daybook" replace />} />
        <Route path="admin/purchases" element={<Navigate to="/payment/daybook" replace />} />

        {/* API & System & Settings */}
        <Route path="api" element={<ApiPage />} />
        <Route path="system" element={<SettingsPage defaultTab="security" />} />
        <Route path="settings" element={<SettingsPage defaultTab="api" />} />
        <Route 
          path="admin/settings" 
          element={
            <AdminRoute>
              <SettingsPage defaultTab="api" />
            </AdminRoute>
          } 
        />

        {/* Default fallback inside layout */}
        <Route path="*" element={<RootRedirect />} />
      </Route>

      {/* Global Fallback */}
      <Route path="*" element={<RootRedirect />} />
    </Routes>
  )
}
