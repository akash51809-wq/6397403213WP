import React, { useState } from 'react'
import { useAuth } from '../../context/AuthContext'
import { getToken } from '../../services/api'

export default function VoiceApiDocsPage() {
  const { notify, currentUser } = useAuth()
  const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'https://your-domain.com'
  const apiToken = currentUser?.apiToken || getToken() || 'YOUR_API_TOKEN'

  const [testTo, setTestTo] = useState('9876543210')
  const [testText, setTestText] = useState('Hello user, your login OTP is 529758')
  const [testLang, setTestLang] = useState('hi')
  const [testNumberMode, setTestNumberMode] = useState('digits')
  const [testSimSlot, setTestSimSlot] = useState(0)
  const [testResult, setTestResult] = useState('')
  const [testing, setTesting] = useState(false)

  const sampleUrl = `${baseUrl}/api/voice/send?token=${encodeURIComponent(apiToken)}&to=${encodeURIComponent(testTo)}&text=${encodeURIComponent(testText)}&lang=${testLang}&numberMode=${testNumberMode}&simSlot=${testSimSlot}`

  const runLiveTest = async (e) => {
    e.preventDefault()
    setTesting(true)
    setTestResult('')
    try {
      const res = await fetch('/api/voice/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiToken}`
        },
        body: JSON.stringify({
          to: testTo,
          text: testText,
          lang: testLang,
          numberMode: testNumberMode,
          simSlot: Number(testSimSlot)
        })
      }).then(r => r.json())
      setTestResult(JSON.stringify(res, null, 2))
    } catch (err) {
      setTestResult(JSON.stringify({ success: false, message: err.message }, null, 2))
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">CALLING GATEWAY · DEVELOPER API</span>
          <h1>Voice Call API Document</h1>
          <p>Send any text via GET/POST API — automatically converts to Voice Note &amp; dials the number</p>
        </div>
      </div>

      <div className="split" style={{ gridTemplateColumns: '1.1fr 1fr', gap: 20 }}>
        {/* API Documentation */}
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Text-to-Voice Auto Call API</h3>
              <p>Endpoint: GET / POST {baseUrl}/api/voice/send</p>
            </div>
            <span className="badge success">Live Ready</span>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#be123c', marginBottom: 6 }}>SAMPLE API URL (GET)</div>
              <pre style={{ background: '#0f172a', color: '#f8fafc', padding: 12, borderRadius: 10, fontSize: 11, overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                {sampleUrl}
              </pre>
              <button type="button" className="btn" style={{ marginTop: 6 }} onClick={() => { navigator.clipboard.writeText(sampleUrl); notify('API URL copied!') }}>
                📋 Copy URL
              </button>
            </div>

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Parameter</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  <tr><td><code>token</code> / <code>apiKey</code></td><td>Your Account API Token</td></tr>
                  <tr><td><code>to</code></td><td>10-digit Target Mobile Number</td></tr>
                  <tr><td><code>text</code></td><td>Any text (auto-converted to Voice Note)</td></tr>
                  <tr><td><code>lang</code></td><td>Voice language: <code>hi</code>, <code>en</code>, <code>gu</code>, etc.</td></tr>
                  <tr><td><code>numberMode</code></td><td><code>digits</code> (1-by-1 OTP) or <code>full</code> (Rupees)</td></tr>
                  <tr><td><code>simSlot</code></td><td><code>0</code> (Auto), <code>1</code> (SIM 1), <code>2</code> (SIM 2)</td></tr>
                  <tr><td><code>audioUrl</code></td><td>Optional pre-recorded audio URL instead of TTS</td></tr>
                </tbody>
              </table>
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#be123c', marginBottom: 6 }}>SAMPLE JSON RESPONSE</div>
              <pre style={{ background: '#0f172a', color: '#e2e8f0', padding: 12, borderRadius: 10, fontSize: 11 }}>
{`{
  "success": true,
  "callId": "call_1798300123456_a1b2",
  "deviceId": "android-device-uuid",
  "simSlot": 1,
  "audioUrl": "/media/vcall_1798300123456.mp3",
  "status": "QUEUED",
  "message": "Voice call dispatched to Android device."
}`}
              </pre>
            </div>
          </div>
        </div>

        {/* Interactive API Tester */}
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Test Voice Call API</h3>
              <p>Text automatically becomes voice &amp; calls target number</p>
            </div>
          </div>
          <form onSubmit={runLiveTest} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="field">
              <label>Target Mobile Number (to)</label>
              <input className="input" value={testTo} onChange={e => setTestTo(e.target.value)} required />
            </div>
            <div className="field">
              <label>Voice Text (text)</label>
              <textarea className="textarea" rows={3} value={testText} onChange={e => setTestText(e.target.value)} required />
            </div>
            <div className="fields">
              <div className="field">
                <label>Language</label>
                <select className="select" value={testLang} onChange={e => setTestLang(e.target.value)}>
                  <option value="hi">Hindi (hi)</option>
                  <option value="en">English (en)</option>
                </select>
              </div>
              <div className="field">
                <label>Number Mode</label>
                <select className="select" value={testNumberMode} onChange={e => setTestNumberMode(e.target.value)}>
                  <option value="digits">1-by-1 Digit (OTP)</option>
                  <option value="full">Full / Rupees</option>
                </select>
              </div>
              <div className="field">
                <label>SIM Slot</label>
                <select className="select" value={testSimSlot} onChange={e => setTestSimSlot(Number(e.target.value))}>
                  <option value={0}>Auto</option>
                  <option value={1}>SIM 1</option>
                  <option value={2}>SIM 2</option>
                </select>
              </div>
            </div>
            <button type="submit" className="btn primary" disabled={testing}>
              {testing ? 'Dialing...' : '📞 Send Test Voice Call'}
            </button>
            {testResult && (
              <pre style={{ background: '#0f172a', color: '#86efac', padding: 12, borderRadius: 10, fontSize: 11, overflowX: 'auto' }}>
                {testResult}
              </pre>
            )}
          </form>
        </div>
      </div>
    </div>
  )
}
