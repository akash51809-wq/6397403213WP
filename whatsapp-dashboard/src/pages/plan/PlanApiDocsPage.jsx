import React, { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import api from '../../services/api'

const OPERATOR_CODE_LIST = [
  { name: 'Airtel', code: 'AT', type: 'Mobile' },
  { name: 'BSNL', code: 'BSNL', type: 'Mobile' },
  { name: 'JIO', code: 'JIO', type: 'Mobile' },
  { name: 'Vi', code: 'VI', type: 'Mobile' },
  { name: 'Airtel DTH', code: 'ATDTH', type: 'DTH' },
  { name: 'Dish TV', code: 'DISHTV', type: 'DTH' },
  { name: 'Sun Direct', code: 'SUNDTH', type: 'DTH' },
  { name: 'Tata Sky', code: 'TATASKY', type: 'DTH' },
  { name: 'Videocon D2H', code: 'VDDTH', type: 'DTH' }
]

const CIRCLE_CODE_LIST = [
  { name: 'Andhra Pradesh & Telangana', code: 'AP' },
  { name: 'Assam', code: 'AS' },
  { name: 'Bihar & Jharkhand', code: 'BR' },
  { name: 'Delhi', code: 'DL' },
  { name: 'Gujarat', code: 'GJ' },
  { name: 'Himachal Pradesh', code: 'HP' },
  { name: 'Haryana', code: 'HR' },
  { name: 'Jammu and Kashmir', code: 'JK' },
  { name: 'Kerala & Lakshadweep', code: 'KL' },
  { name: 'Karnataka', code: 'KA' },
  { name: 'Kolkata', code: 'KO' },
  { name: 'Maharashtra & Goa', code: 'MH' },
  { name: 'Madhya Pradesh & Chhattisgarh', code: 'MP' },
  { name: 'Mumbai', code: 'MU' },
  { name: 'North East', code: 'NE' },
  { name: 'Odisha', code: 'OR' },
  { name: 'Punjab', code: 'PB' },
  { name: 'Rajasthan', code: 'RJ' },
  { name: 'Tamil Nadu', code: 'TN' },
  { name: 'Uttar Pradesh (East)', code: 'UE' },
  { name: 'Uttar Pradesh (West)', code: 'UW' },
  { name: 'West Bengal', code: 'WB' },
  { name: 'Ghaziabad & Noida', code: 'GB' },
  { name: 'Jharkhand', code: 'JH' },
  { name: 'All Circle', code: 'OTH' },
  { name: 'Chhattisgarh', code: 'CG' }
]

export default function PlanApiDocsPage() {
  const { notify } = useAuth()
  const navigate = useNavigate()

  const [stats, setStats] = useState({
    remainingHits: 100,
    apiToken: 'tok_live_demo',
    mobile: '9840123456'
  })

  const [activeTab, setActiveTab] = useState('operator')
  const [testMobile, setTestMobile] = useState('9840123456')
  const [testOpCode, setTestOpCode] = useState('AT')
  const [testCircleCode, setTestCircleCode] = useState('UE')
  const [testRofferOpCode, setTestRofferOpCode] = useState('AT')
  const [testDthNumber, setTestDthNumber] = useState('1024567890')
  const [testDthOpCode, setTestDthOpCode] = useState('TATASKY')
  const [testRechargeOpCode, setTestRechargeOpCode] = useState('AT')
  const [testLoading, setTestLoading] = useState(false)
  const [testResponse, setTestResponse] = useState(null)
  const [copiedCurl, setCopiedCurl] = useState(false)

  const origin = window.location.origin

  useEffect(() => {
    api('/api/plans/user/stats')
      .then(data => {
        if (data.success && data.stats) {
          setStats(data.stats)
          if (data.stats.mobile) setTestMobile(data.stats.mobile)
        }
      })
      .catch(() => {})
  }, [])

  const endpoints = {
    operator: {
      name: 'Operator & Circle Fetch API',
      sourceBadge: 'Live Operator Lookup',
      path: '/api/Mobile/OperatorFetchNew',
      method: 'GET / POST',
      desc: 'High-speed telecom operator and circle detection by 10-digit mobile number.',
      params: [
        { name: 'ApiUserID', req: 'Required', desc: 'Your registered mobile number / Member ID' },
        { name: 'token', req: 'Required', desc: 'Your primary Plan API secret token (or ApiPassword)' },
        { name: 'Mobileno', req: 'Required', desc: '10-digit Indian mobile number to check' }
      ],
      sampleCurl: `curl -X GET "${origin}/api/Mobile/OperatorFetchNew?ApiUserID=${stats.mobile}&token=${stats.apiToken}&Mobileno=${testMobile}"`,
      sampleResponse: {
        "ERROR": "0",
        "STATUS": "1",
        "Mobile": testMobile,
        "Operator": "AIRTEL",
        "OpCode": "2",
        "Circle": "Chennai",
        "CircleCode": "40",
        "Message": "Successfully"
      }
    },
    plans: {
      name: 'Mobile Plans Fetch API',
      sourceBadge: 'Saved Plan Database',
      path: '/api/Mobile/Operatorplan',
      method: 'GET / POST',
      desc: 'Query categorized recharge plans (FULLTT, DATA, SMS, Romaing, FRC, STV) from saved database by operatorcode and cricle.',
      params: [
        { name: 'apimember_id', req: 'Required', desc: 'Your registered mobile number / Member ID' },
        { name: 'api_password', req: 'Required', desc: 'Your primary Plan API secret token (tok_...)' },
        { name: 'operatorcode', req: 'Required', desc: 'Operator Code from list below (e.g. AT, JIO, VI, BSNL)' },
        { name: 'cricle', req: 'Required', desc: 'Circle Code from list below (e.g. UE, RJ, DL, AP, OTH)' }
      ],
      sampleCurl: `curl -X GET "${origin}/api/Mobile/Operatorplan?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&operatorcode=${testOpCode}&cricle=${testCircleCode}"`,
      sampleResponse: {
        "ERROR": "0",
        "STATUS": "0",
        "Operator": "Airtel",
        "Circle": "Uttar Pradesh (East)",
        "RDATA": {
          "FULLTT": [{ "rs": 199, "validity": "28 Days", "desc": "Calls : Truly Unlimited | Data : 3GB Total | SMS : 300", "Type": "unlimited" }],
          "DATA": [{ "rs": 19, "validity": "1 Day", "desc": "Data : 1GB High Speed 4G/5G Data Add-on", "Type": "data" }]
        },
        "MESSAGE": "Operator Plan Successfully"
      }
    },
    roffer: {
      name: 'R-Offer (Best Offers) API',
      sourceBadge: 'Live Offer Engine',
      path: '/api/Mobile/RofferCheck',
      method: 'GET / POST',
      desc: 'Query live segmented best customized recharge offers for customer SIM numbers (Airtel & Vi supported).',
      params: [
        { name: 'apimember_id', req: 'Required', desc: 'Your registered mobile number / Member ID' },
        { name: 'api_password', req: 'Required', desc: 'Your primary Plan API secret token (tok_...)' },
        { name: 'operator_code', req: 'Required', desc: 'Operator code (AT / 2 for Airtel, VI / 6 for Vi)' },
        { name: 'mobile_no', req: 'Required', desc: '10-digit customer mobile number' }
      ],
      sampleCurl: `curl -X GET "${origin}/api/Mobile/RofferCheck?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&operator_code=${testRofferOpCode}&mobile_no=${testMobile}"`,
      sampleResponse: {
        "ERROR": "0",
        "STATUS": "1",
        "MOBILENO": testMobile,
        "RDATA": [
          { "price": "349", "commissionUnit": "A", "ofrtext": "Get Apple Music upto 6 months, UL 5G and 2GB/day for 28 days at Rs349", "logdesc": "Get Apple Music upto 6 months, UL 5G and 2GB/day for 28 days at Rs349", "commissionAmount": "0" }
        ],
        "MESSAGE": "Offer Successfully Checked"
      }
    },
    dth: {
      name: 'DTH Customer Info API',
      sourceBadge: 'Live DTH Verification',
      path: '/api/Mobile/DthInfoWithLastRechargeDate',
      altPath: '/DTHinfoDetails.aspx',
      method: 'GET / POST',
      desc: 'Query customer account balance, monthly pack amount, plan name, and next due date for DTH subscriber numbers.',
      params: [
        { name: 'apimember_id', req: 'Required', desc: 'Your registered mobile number / Member ID' },
        { name: 'api_password', req: 'Required', desc: 'Your primary Plan API secret token (tok_...)' },
        { name: 'mobile_no', req: 'Required', desc: 'DTH VC / Subscriber ID / Smart card number' },
        { name: 'Opcode', req: 'Required', desc: 'DTH Operator Code (TATASKY / 28, ATDTH / 24, DISHTV / 25, SUNDTH / 27, VDDTH / 29)' }
      ],
      sampleCurl: `curl -X GET "${origin}/api/Mobile/DthInfoWithLastRechargeDate?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&mobile_no=${testDthNumber}&Opcode=${testDthOpCode}"`,
      sampleResponse: {
        "error": "0",
        "DATA": {
          "VC": testDthNumber,
          "Name": "MR Milind .",
          "Rmn": testDthNumber,
          "Balance": "310.28",
          "Monthly": "310",
          "Next Recharge Date": "2026-12-30",
          "Plan": "Mega HD Pack",
          "Operator": "TATA Sky"
        },
        "Message": "Offer Successfully Checked"
      }
    },
    recharge: {
      name: 'Last Recharge Check API',
      sourceBadge: 'Live Recharge Verify',
      path: '/RechargeCheck.aspx',
      altPath: '/api/Mobile/RechargeCheck',
      method: 'GET / POST',
      desc: 'Verify last recharge amount, last recharge date, operator name, and active pack expiry date for any mobile or DTH number.',
      params: [
        { name: 'apimember_id', req: 'Required', desc: 'Your registered mobile number or Member ID (or ApiUserID)' },
        { name: 'api_password', req: 'Required', desc: 'Your primary Plan API secret token (or token)' },
        { name: 'mobile_no', req: 'Required', desc: '10-digit mobile number or DTH VC / Subscriber ID' },
        { name: 'Opcode', req: 'Required', desc: 'Operator code (AT, JIO, VI, BSNL, TATASKY, ATDTH, DISHTV, SUNDTH, VDDTH)' }
      ],
      sampleCurl: `curl -X GET "${origin}/RechargeCheck.aspx?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&mobile_no=${testMobile}&Opcode=${testRechargeOpCode}"`,
      sampleResponse: {
        "error": "0",
        "status": "1",
        "Operator Name": "Airtel",
        "Amount": "199",
        "Mobile No": testMobile,
        "Expiry Date": "2026-12-28",
        "Last Recharge Date": "2026/12/01",
        "DATA": {
          "Operator Name": "Airtel",
          "Amount": "199",
          "Mobile No": testMobile,
          "Expiry Date": "2026-12-28",
          "Last Recharge Date": "2026/12/01"
        },
        "Message": "Offer Successfully Checked"
      }
    }
  }

  const current = endpoints[activeTab]

  const handleRunTest = async () => {
    try {
      setTestLoading(true)
      setTestResponse(null)
      let url = ''

      if (activeTab === 'operator') {
        url = `/api/Mobile/OperatorFetchNew?ApiUserID=${stats.mobile}&token=${stats.apiToken}&Mobileno=${testMobile}`
      } else if (activeTab === 'plans') {
        url = `/api/Mobile/Operatorplan?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&operatorcode=${testOpCode}&cricle=${testCircleCode}`
      } else if (activeTab === 'roffer') {
        url = `/api/Mobile/RofferCheck?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&operator_code=${testRofferOpCode}&mobile_no=${testMobile}`
      } else if (activeTab === 'dth') {
        url = `/api/Mobile/DthInfoWithLastRechargeDate?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&mobile_no=${testDthNumber}&Opcode=${testDthOpCode}`
      } else if (activeTab === 'recharge') {
        url = `/RechargeCheck.aspx?apimember_id=${stats.mobile}&api_password=${stats.apiToken}&mobile_no=${testMobile}&Opcode=${testRechargeOpCode}`
      }

      const res = await fetch(url)
      const data = await res.json()
      setTestResponse(data)
    } catch (err) {
      notify('Test execution error: ' + err.message)
    } finally {
      setTestLoading(false)
    }
  }

  const handleCopyCurl = () => {
    navigator.clipboard.writeText(current.sampleCurl)
    setCopiedCurl(true)
    notify('cURL command copied!')
    setTimeout(() => setCopiedCurl(false), 2500)
  }

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow" style={{ color: '#ea580c' }}>DEVELOPER INTEGRATION</span>
          <h1>Plan API Developer Documentation</h1>
          <p>RESTful APIs for automated telecom discovery, plan querying, and customer verification with cURL snippets.</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={() => navigate('/plans/dashboard')}>
            ⌂ Dashboard
          </button>
          <button type="button" className="btn primary" onClick={() => navigate('/subscription?service=plan')}>
            💎 Buy API Hits
          </button>
        </div>
      </div>

      {/* Live Credentials Banner */}
      <div className="card" style={{ marginBottom: 20, border: '1px solid rgba(249,115,22,0.3)', background: 'linear-gradient(145deg, #fffaf5, #fff5eb)' }}>
        <div className="card-body" style={{ padding: 18 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 14, alignItems: 'center' }}>
            <div>
              <small style={{ color: '#78867f', fontSize: 10, display: 'block', fontWeight: 700 }}>API BASE URL</small>
              <strong style={{ color: '#431407', fontSize: 13, fontFamily: 'monospace' }}>{origin}</strong>
            </div>
            <div>
              <small style={{ color: '#78867f', fontSize: 10, display: 'block', fontWeight: 700 }}>YOUR MEMBER ID</small>
              <strong style={{ color: '#ea580c', fontSize: 13, fontFamily: 'monospace' }}>{stats.mobile || 'Your Mobile'}</strong>
            </div>
            <div>
              <small style={{ color: '#78867f', fontSize: 10, display: 'block', fontWeight: 700 }}>YOUR API TOKEN</small>
              <strong style={{ color: '#ea580c', fontSize: 12, fontFamily: 'monospace' }}>
                {stats.apiToken ? `${stats.apiToken.slice(0, 10)}...` : 'tok_...'}
              </strong>
            </div>
            <div style={{ textAlign: 'right' }}>
              <span className="badge success">
                {stats.remainingHits} Hits Available
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Endpoints Tab Switcher */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, overflowX: 'auto' }}>
        {Object.entries(endpoints).map(([key, item]) => (
          <button
            key={key}
            type="button"
            className={`btn ${activeTab === key ? 'primary' : ''}`}
            onClick={() => { setActiveTab(key); setTestResponse(null); }}
            style={{ padding: '8px 16px', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap' }}
          >
            {item.name}
          </button>
        ))}
      </div>

      {/* Main Endpoint Details */}
      <div className="card" style={{ marginBottom: 20 }}>
        <div className="card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{
              padding: '4px 8px',
              borderRadius: 6,
              background: '#ea580c',
              color: '#fff',
              fontSize: 11,
              fontWeight: 800
            }}>
              {current.method}
            </span>
            <code style={{ fontSize: 14, fontWeight: 700, color: '#431407' }}>
              {current.path}
            </code>
            {current.altPath && (
              <span style={{ fontSize: 11, color: '#78867f', marginLeft: 4 }}>
                (or <code>{current.altPath}</code>)
              </span>
            )}
            {current.sourceBadge && (
              <span className="badge" style={{ background: '#dcfce7', color: '#166534', fontWeight: 700, fontSize: 11 }}>
                {current.sourceBadge}
              </span>
            )}
          </div>
          <button type="button" className="btn" onClick={handleCopyCurl}>
            {copiedCurl ? '✓ cURL Copied' : 'Copy cURL'}
          </button>
        </div>

        <div className="card-body">
          <p style={{ color: '#431407', fontSize: 13, lineHeight: 1.5, margin: '0 0 16px 0' }}>
            {current.desc}
          </p>

          {/* Parameters Table */}
          <h4 style={{ fontSize: 13, fontWeight: 800, color: '#431407', marginBottom: 8 }}>
            Request Parameters
          </h4>
          <div className="table-wrap" style={{ marginBottom: 20 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Requirement</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {current.params.map((p, idx) => (
                  <tr key={idx}>
                    <td><code style={{ color: '#ea580c', fontWeight: 700 }}>{p.name}</code></td>
                    <td><span className="badge" style={{ background: '#fed7aa', color: '#9a3412', fontWeight: 700 }}>{p.req}</span></td>
                    <td>{p.desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Operator Code & Circle Code Reference Tables (Shown in Mobile Plans Fetch API) */}
          {activeTab === 'plans' && (
            <div style={{ marginBottom: 22 }}>
              <h4 style={{ fontSize: 13, fontWeight: 800, color: '#431407', marginBottom: 10 }}>
                Operator Code (<code>operatorcode=</code>) &amp; Circle Code (<code>cricle=</code>) List
              </h4>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
                {/* Operator List Table */}
                <div className="table-wrap" style={{ border: '1px solid rgba(249,115,22,0.2)', borderRadius: 10, overflow: 'hidden' }}>
                  <table className="table" style={{ margin: 0 }}>
                    <thead>
                      <tr>
                        <th>Operator Name</th>
                        <th>Operator Code</th>
                        <th>Service Type</th>
                      </tr>
                    </thead>
                    <tbody>
                      {OPERATOR_CODE_LIST.map((op) => (
                        <tr
                          key={op.code}
                          style={{ cursor: 'pointer' }}
                          title="Click to test with this Operator Code"
                          onClick={() => {
                            setTestOpCode(op.code)
                            navigator.clipboard?.writeText(op.code).catch(() => {})
                            notify(`Operator Code "${op.code}" selected & copied!`)
                          }}
                        >
                          <td style={{ fontWeight: 700 }}>{op.name}</td>
                          <td>
                            <code style={{ color: '#0d9488', fontWeight: 800 }}>{op.code}</code>
                          </td>
                          <td>
                            <span style={{ color: op.type === 'DTH' ? '#7c3aed' : '#2563eb', fontWeight: 700 }}>
                              {op.type}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Circle List Table */}
                <div className="table-wrap" style={{ border: '1px solid rgba(249,115,22,0.2)', borderRadius: 10, overflow: 'hidden', maxHeight: 420, overflowY: 'auto' }}>
                  <table className="table" style={{ margin: 0 }}>
                    <thead>
                      <tr>
                        <th>Circle Name</th>
                        <th>Circle Code</th>
                      </tr>
                    </thead>
                    <tbody>
                      {CIRCLE_CODE_LIST.map((c) => (
                        <tr
                          key={c.code}
                          style={{ cursor: 'pointer' }}
                          title="Click to test with this Circle Code"
                          onClick={() => {
                            setTestCircleCode(c.code)
                            navigator.clipboard?.writeText(c.code).catch(() => {})
                            notify(`Circle Code "${c.code}" selected & copied!`)
                          }}
                        >
                          <td style={{ fontWeight: 700 }}>{c.name}</td>
                          <td>
                            <code style={{ color: '#0d9488', fontWeight: 800 }}>{c.code}</code>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* cURL Snippet */}
          <h4 style={{ fontSize: 13, fontWeight: 800, color: '#431407', marginBottom: 8 }}>
            cURL Request Snippet
          </h4>
          <pre style={{
            margin: '0 0 16px 0',
            padding: 14,
            borderRadius: 12,
            background: '#2a1205',
            color: '#fdba74',
            fontSize: 12,
            overflowX: 'auto',
            fontFamily: 'monospace'
          }}>
            {current.sampleCurl}
          </pre>

          {/* Expected Sample JSON Response */}
          <h4 style={{ fontSize: 13, fontWeight: 800, color: '#431407', marginBottom: 8 }}>
            Expected JSON Response Format
          </h4>
          <pre style={{
            margin: '0 0 20px 0',
            padding: 14,
            borderRadius: 12,
            background: '#0f172a',
            color: '#86efac',
            fontSize: 12,
            overflowX: 'auto',
            fontFamily: 'monospace'
          }}>
            {JSON.stringify(current.sampleResponse, null, 2)}
          </pre>

          {/* Interactive Request Tester */}
          <div style={{
            padding: 16,
            borderRadius: 14,
            border: '1px solid rgba(249,115,22,0.22)',
            background: 'linear-gradient(145deg, #fffaf5, #fff5eb)',
            marginBottom: 20
          }}>
            <h4 style={{ fontSize: 13, fontWeight: 800, color: '#431407', margin: '0 0 10px 0' }}>
              ⚡ Interactive Sandbox (Try It Live)
            </h4>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
              {activeTab === 'plans' ? (
                <>
                  <select
                    className="select"
                    value={testOpCode}
                    onChange={(e) => setTestOpCode(e.target.value)}
                    style={{ maxWidth: 210 }}
                  >
                    {OPERATOR_CODE_LIST.filter(op => op.type === 'Mobile').map(op => (
                      <option key={op.code} value={op.code}>
                        {op.name} ({op.code})
                      </option>
                    ))}
                  </select>
                  <select
                    className="select"
                    value={testCircleCode}
                    onChange={(e) => setTestCircleCode(e.target.value)}
                    style={{ maxWidth: 260 }}
                  >
                    {CIRCLE_CODE_LIST.map(c => (
                      <option key={c.code} value={c.code}>
                        {c.name} ({c.code})
                      </option>
                    ))}
                  </select>
                </>
              ) : activeTab === 'dth' ? (
                <>
                  <select
                    className="select"
                    value={testDthOpCode}
                    onChange={(e) => setTestDthOpCode(e.target.value)}
                    style={{ maxWidth: 210 }}
                  >
                    {OPERATOR_CODE_LIST.filter(op => op.type === 'DTH').map(op => (
                      <option key={op.code} value={op.code}>
                        {op.name} ({op.code})
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="input"
                    placeholder="DTH VC / Subscriber ID"
                    value={testDthNumber}
                    onChange={(e) => setTestDthNumber(e.target.value)}
                    style={{ maxWidth: 240 }}
                  />
                </>
              ) : (
                <>
                  {activeTab === 'roffer' && (
                    <select
                      className="select"
                      value={testRofferOpCode}
                      onChange={(e) => setTestRofferOpCode(e.target.value)}
                      style={{ maxWidth: 180 }}
                    >
                      <option value="AT">Airtel (AT)</option>
                      <option value="VI">Vi (VI)</option>
                    </select>
                  )}
                  {activeTab === 'recharge' && (
                    <select
                      className="select"
                      value={testRechargeOpCode}
                      onChange={(e) => setTestRechargeOpCode(e.target.value)}
                      style={{ maxWidth: 210 }}
                    >
                      {OPERATOR_CODE_LIST.map(op => (
                        <option key={op.code} value={op.code}>
                          {op.name} ({op.code})
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    type="text"
                    className="input"
                    placeholder="Test Mobile / VC Number"
                    value={testMobile}
                    onChange={(e) => setTestMobile(e.target.value)}
                    style={{ maxWidth: 260 }}
                  />
                </>
              )}
              <button
                type="button"
                className="btn primary"
                onClick={handleRunTest}
                disabled={testLoading}
              >
                {testLoading ? 'Executing Request...' : 'Send Live Request ↗'}
              </button>
            </div>

            {testResponse && (
              <div>
                <label style={{ fontSize: 10, fontWeight: 700, color: '#78867f', display: 'block', marginBottom: 4 }}>
                  LIVE SERVER RESPONSE:
                </label>
                <pre style={{
                  margin: 0,
                  padding: 12,
                  borderRadius: 10,
                  background: '#183126',
                  color: '#4ade80',
                  fontSize: 12,
                  overflowX: 'auto',
                  fontFamily: 'monospace'
                }}>
                  {JSON.stringify(testResponse, null, 2)}
                </pre>
              </div>
            )}
          </div>

          {/* Standard Status Code Guide */}
          <h4 style={{ fontSize: 13, fontWeight: 800, color: '#431407', marginBottom: 8 }}>
            API Response Codes Reference
          </h4>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>STATUS / ERROR</th>
                  <th>Meaning</th>
                  <th>Action Required</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><code>0 / 1</code></td>
                  <td><span className="badge success">Success</span></td>
                  <td>Request executed successfully. Data returned.</td>
                </tr>
                <tr>
                  <td><code>2</code></td>
                  <td><span className="badge pending">Invalid Parameter</span></td>
                  <td>Check mobile number format (must be 10 digits).</td>
                </tr>
                <tr>
                  <td><code>3</code></td>
                  <td><span className="badge failed">Auth Failed</span></td>
                  <td>Verify ApiUserID and secret Token.</td>
                </tr>
                <tr>
                  <td><code>4</code></td>
                  <td><span className="badge failed">Insufficient Hits</span></td>
                  <td>Account hits balance exhausted. Recharge hit pack.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
