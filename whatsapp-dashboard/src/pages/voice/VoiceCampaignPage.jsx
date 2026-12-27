import React, { useState, useEffect, useRef } from 'react'
import { useAuth } from '../../context/AuthContext'
import { getToken, api } from '../../services/api'

const VOICE_LANGUAGES = [
  { code: 'hi', label: 'Hindi (हिन्दी)' },
  { code: 'en', label: 'English (US/IN)' },
  { code: 'gu', label: 'Gujarati (ગુજરાતી)' },
  { code: 'mr', label: 'Marathi (मराठी)' },
  { code: 'bn', label: 'Bengali (বাংলা)' },
  { code: 'ta', label: 'Tamil (தமிழ்)' },
  { code: 'te', label: 'Telugu (తెలుగు)' }
]

export default function VoiceCampaignPage() {
  const { notify } = useAuth()
  const [devices, setDevices] = useState([])
  const [campaigns, setCampaigns] = useState([])
  const [recordings, setRecordings] = useState([])

  // Form state
  const [name, setName] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [simSlot, setSimSlot] = useState(0)
  const [voiceType, setVoiceType] = useState('tts') // 'tts' | 'upload'
  const [voiceText, setVoiceText] = useState('')
  const [voiceLang, setVoiceLang] = useState('hi')
  const [numberMode, setNumberMode] = useState('digits')
  const [selectedAudioUrl, setSelectedAudioUrl] = useState('')
  const [selectedAudioName, setSelectedAudioName] = useState('')
  const [callIntervalSec, setCallIntervalSec] = useState(10)
  const [numbersText, setNumbersText] = useState('')

  const [creating, setCreating] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [convertingVoice, setConvertingVoice] = useState(false)
  const [previewUrl, setPreviewUrl] = useState('')
  const audioRef = useRef(null)

  const authHeaders = () => {
    const token = getToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  const loadAll = async () => {
    try {
      const [devRes, campRes, recRes] = await Promise.all([
        fetch('/api/voice/devices', { headers: authHeaders() }).then(r => r.json()),
        fetch('/api/voice/campaigns', { headers: authHeaders() }).then(r => r.json()),
        fetch('/api/voice/recordings', { headers: authHeaders() }).then(r => r.json())
      ])
      if (devRes.success) setDevices(devRes.devices || [])
      if (campRes.success) setCampaigns(campRes.campaigns || [])
      if (recRes.success) setRecordings(recRes.recordings || [])
    } catch (e) {}
  }

  useEffect(() => {
    loadAll()
    const timer = setInterval(loadAll, 8000)
    return () => clearInterval(timer)
  }, [])

  const handlePreviewTts = async () => {
    if (!voiceText.trim()) return notify('Please enter text for Text-to-Voice preview.')
    setConvertingVoice(true)
    try {
      const res = await api('/api/user/tts-convert', {
        method: 'POST',
        body: JSON.stringify({ text: voiceText.trim(), lang: voiceLang, numberMode })
      })
      if (res.success && res.data) {
        const b64 = res.data.split(',')[1]
        const bin = atob(b64)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }))
        setPreviewUrl(prev => { if (prev) try { URL.revokeObjectURL(prev) } catch (e) {} return blobUrl })
        setTimeout(() => {
          if (audioRef.current) {
            audioRef.current.load()
            audioRef.current.play().catch(() => {})
          }
        }, 120)
      } else {
        notify(res.message || 'TTS preview failed')
      }
    } catch (err) {
      notify('Preview error: ' + err.message)
    } finally {
      setConvertingVoice(false)
    }
  }

  const handleUploadAudio = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    try {
      const reader = new FileReader()
      reader.onload = async () => {
        const res = await fetch('/api/voice/recordings/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            name: file.name,
            fileName: file.name,
            mimetype: file.type || 'audio/mpeg',
            data: reader.result
          })
        }).then(r => r.json())
        if (res.success && res.recording) {
          notify('Voice recording uploaded!')
          setSelectedAudioUrl(res.recording.audio_url)
          setSelectedAudioName(res.recording.name)
          loadAll()
        } else {
          notify('Upload failed: ' + (res.message || 'Unknown error'))
        }
        setUploading(false)
      }
      reader.readAsDataURL(file)
    } catch (err) {
      notify('Upload error: ' + err.message)
      setUploading(false)
    }
  }

  const handleCreateCampaign = async (e) => {
    e.preventDefault()
    if (!name.trim()) return notify('Campaign Name is required.')
    if (!numbersText.trim()) return notify('Please enter at least one mobile number.')
    if (voiceType === 'tts' && !voiceText.trim()) return notify('Please enter Text-to-Voice script.')
    if (voiceType === 'upload' && !selectedAudioUrl) return notify('Please select or upload a voice recording.')

    setCreating(true)
    try {
      const res = await fetch('/api/voice/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          name: name.trim(),
          deviceId,
          simSlot: Number(simSlot),
          voiceType,
          voiceText: voiceText.trim(),
          voiceLang,
          numberMode,
          audioUrl: selectedAudioUrl,
          audioName: selectedAudioName,
          callIntervalSec: Number(callIntervalSec),
          numbers: numbersText
        })
      }).then(r => r.json())

      if (res.success) {
        notify('Voice Campaign created! Click Start to begin dialing.')
        setName('')
        setNumbersText('')
        loadAll()
      } else {
        notify('Create failed: ' + res.message)
      }
    } catch (err) {
      notify('Error: ' + err.message)
    } finally {
      setCreating(false)
    }
  }

  const handleCampaignAction = async (id, action) => {
    try {
      const res = await fetch(`/api/voice/campaigns/${id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ action })
      }).then(r => r.json())
      if (res.success) {
        notify(`Campaign ${action.toUpperCase()}ED`)
        loadAll()
      } else {
        notify(res.message || 'Action failed')
      }
    } catch (err) {
      notify('Action error: ' + err.message)
    }
  }

  return (
    <div className="content">
      <div className="hero">
        <div>
          <span className="eyebrow">CALLING GATEWAY · VOICE CAMPAIGN</span>
          <h1>Voice Call Campaigns</h1>
          <p>Create automated voice call campaigns with Text-to-Voice (TTS) or Uploaded Audio</p>
        </div>
      </div>

      <div className="split" style={{ gridTemplateColumns: '1.1fr 1fr', gap: 20 }}>
        {/* Create Campaign Card */}
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Create Voice Campaign</h3>
              <p>Select Device, SIM, Voice &amp; Call Interval</p>
            </div>
          </div>
          <form onSubmit={handleCreateCampaign} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="field">
              <label>Campaign Name *</label>
              <input className="input" placeholder="e.g. Payment Reminder / OTP Alert" value={name} onChange={e => setName(e.target.value)} required />
            </div>

            <div className="fields">
              <div className="field">
                <label>Select Android Device</label>
                <select className="select" value={deviceId} onChange={e => setDeviceId(e.target.value)}>
                  <option value="">Auto Select (Online Calling Device)</option>
                  {devices.map(d => (
                    <option key={d.device_id} value={d.device_id}>
                      {d.device_name || d.device_id} ({d.is_online ? 'Online' : 'Offline'})
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label>Select SIM</label>
                <select className="select" value={simSlot} onChange={e => setSimSlot(Number(e.target.value))}>
                  <option value={0}>Auto (Both SIM)</option>
                  <option value={1}>SIM 1</option>
                  <option value={2}>SIM 2</option>
                </select>
              </div>

              <div className="field">
                <label>Call Interval (Seconds)</label>
                <input type="number" min={3} max={300} className="input" value={callIntervalSec} onChange={e => setCallIntervalSec(e.target.value)} />
              </div>
            </div>

            {/* Voice Source Toggle: Text-to-Voice vs Upload Voice */}
            <div className="field">
              <label>Select Voice Recording / Text-to-Voice</label>
              <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                <button type="button" className={`btn ${voiceType === 'tts' ? 'primary' : ''}`} onClick={() => setVoiceType('tts')}>
                  🎙 Text-to-Voice (TTS)
                </button>
                <button type="button" className={`btn ${voiceType === 'upload' ? 'primary' : ''}`} onClick={() => setVoiceType('upload')}>
                  📁 Upload Voice Recording
                </button>
              </div>

              {voiceType === 'tts' ? (
                <div style={{ padding: 12, borderRadius: 12, background: 'rgba(225,29,72,0.05)', border: '1px solid rgba(225,29,72,0.18)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <textarea
                    className="textarea"
                    rows={3}
                    placeholder="Type text to convert to voice (e.g. Hello user, your login OTP is 529758)..."
                    value={voiceText}
                    onChange={e => setVoiceText(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <select className="select" style={{ maxWidth: 160 }} value={voiceLang} onChange={e => setVoiceLang(e.target.value)}>
                      {VOICE_LANGUAGES.map(l => <option key={l.code} value={l.code}>{l.label}</option>)}
                    </select>
                    <button type="button" className={`btn ${numberMode === 'digits' ? 'primary' : ''}`} style={{ fontSize: 11 }} onClick={() => setNumberMode('digits')}>
                      🔢 1-by-1 Digit
                    </button>
                    <button type="button" className={`btn ${numberMode === 'full' ? 'primary' : ''}`} style={{ fontSize: 11 }} onClick={() => setNumberMode('full')}>
                      ₹ Full / Rupees
                    </button>
                    <button type="button" className="btn" onClick={handlePreviewTts} disabled={convertingVoice}>
                      {convertingVoice ? 'Converting...' : '🔊 Preview Audio'}
                    </button>
                  </div>
                  {previewUrl && (
                    <audio ref={audioRef} key={previewUrl} src={previewUrl} controls style={{ width: '100%', height: 34 }} />
                  )}
                </div>
              ) : (
                <div style={{ padding: 12, borderRadius: 12, background: 'rgba(225,29,72,0.05)', border: '1px solid rgba(225,29,72,0.18)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <input type="file" accept=".mp3,.wav,.ogg,.m4a,audio/*" onChange={handleUploadAudio} disabled={uploading} />
                  {recordings.length > 0 && (
                    <select
                      className="select"
                      value={selectedAudioUrl}
                      onChange={e => {
                        const rec = recordings.find(r => r.audio_url === e.target.value)
                        setSelectedAudioUrl(e.target.value)
                        setSelectedAudioName(rec?.name || '')
                      }}
                    >
                      <option value="">-- Select Uploaded Recording --</option>
                      {recordings.map(r => (
                        <option key={r.id} value={r.audio_url}>{r.name}</option>
                      ))}
                    </select>
                  )}
                  {selectedAudioName && <small style={{ color: '#16a34a', fontWeight: 700 }}>Selected: {selectedAudioName}</small>}
                </div>
              )}
            </div>

            <div className="field">
              <label>Target Mobile Numbers (comma or newline separated)</label>
              <textarea
                className="textarea"
                rows={4}
                placeholder={'9876543210\n9123456789'}
                value={numbersText}
                onChange={e => setNumbersText(e.target.value)}
                required
              />
            </div>

            <button type="submit" className="btn primary" disabled={creating}>
              {creating ? 'Creating...' : 'Save Voice Campaign'}
            </button>
          </form>
        </div>

        {/* Campaigns List */}
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Campaigns ({campaigns.length})</h3>
              <p>Start, Pause, or Stop dialing</p>
            </div>
            <button type="button" className="btn" onClick={loadAll}>↻</button>
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            {campaigns.length === 0 ? (
              <div className="empty">
                <div style={{ fontSize: 32, marginBottom: 6 }}>📢</div>
                <strong>No Voice Campaigns Yet</strong>
                <p>Create a campaign on the left to start dialing.</p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Campaign</th>
                      <th>Progress</th>
                      <th>Status</th>
                      <th>Controls</th>
                    </tr>
                  </thead>
                  <tbody>
                    {campaigns.map(c => (
                      <tr key={c.id}>
                        <td>
                          <div style={{ fontWeight: 700 }}>{c.name}</div>
                          <div style={{ fontSize: 10, color: '#64748b' }}>
                            {c.voice_type === 'tts' ? '🎙 TTS' : '📁 Audio'} · SIM {c.sim_slot === 0 ? 'Auto' : c.sim_slot} · {c.call_interval_sec}s
                          </div>
                          {c.last_error && (
                            <div style={{ fontSize: 10, color: '#dc2626', marginTop: 2 }}>⚠️ {c.last_error}</div>
                          )}
                        </td>
                        <td>
                          <strong>{c.current_index || 0} / {(c.numbers || []).length}</strong>
                        </td>
                        <td>
                          <span className={`badge ${c.status === 'RUNNING' ? 'success' : (c.status === 'COMPLETED' ? 'info' : 'failed')}`}>
                            {c.status}
                          </span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {c.status !== 'RUNNING' && c.status !== 'COMPLETED' && (
                              <button type="button" className="btn primary" style={{ padding: '4px 8px', fontSize: 10 }} onClick={() => handleCampaignAction(c.id, 'start')}>▶ Start</button>
                            )}
                            {c.status === 'RUNNING' && (
                              <button type="button" className="btn" style={{ padding: '4px 8px', fontSize: 10 }} onClick={() => handleCampaignAction(c.id, 'pause')}>⏸ Pause</button>
                            )}
                            {c.status !== 'STOPPED' && c.status !== 'COMPLETED' && (
                              <button type="button" className="btn" style={{ padding: '4px 8px', fontSize: 10, color: '#dc2626' }} onClick={() => handleCampaignAction(c.id, 'stop')}>⏹ Stop</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
