import React from 'react'
import { Link } from 'react-router-dom'

export default function RoboticsSubPage({ section, title }) {
  return (
    <div className="content">
      <div
        className="card"
        style={{
          maxWidth: 760,
          margin: '24px auto',
          borderRadius: 18,
          border: '1.5px solid rgba(13, 148, 136, 0.22)',
          textAlign: 'center',
          padding: '44px 24px'
        }}
      >
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '5px 14px',
            borderRadius: 999,
            background: '#ccfbf1',
            color: '#0f766e',
            fontSize: 11,
            fontWeight: 800,
            letterSpacing: '.6px',
            marginBottom: 14
          }}
        >
          🤖 ROBOTICS · {section}
        </div>
        <h2 style={{ margin: '0 0 8px', fontSize: 22, fontWeight: 800, color: '#134e4a' }}>
          {title}
        </h2>
        <p style={{ margin: '0 0 22px', fontSize: 13.5, color: '#4b7b76' }}>
          इस सब-मेनू का पेज डिज़ाइन और फ़ंक्शनैलिटी अगले चरण में 1-1 करके जोड़ी जाएगी।
        </p>
        <Link to="/robotics/dashboard" className="btn primary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          ← Back to Robotics Dashboard
        </Link>
      </div>
    </div>
  )
}
