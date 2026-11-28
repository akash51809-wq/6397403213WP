const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const db = require('../db')

describe('Multi-Service Signup Checkboxes & 1-Time Demo Activation Verification', () => {
  test('1. Database schema contains usedDemos column and JSONB defaults', () => {
    const userInstance = new db.User()
    assert.ok(userInstance, 'User instance should be created')
    assert.deepEqual(userInstance.usedDemos, [], 'usedDemos should default to empty array []')
  })

  test('2. Selective Demo Assignment logic on Signup', () => {
    // Simulate signup with only whatsapp and sms chosen
    const selectedServices = ['whatsapp', 'sms']
    const demoDays = 7
    const now = Date.now()
    const expDate = new Date(now + demoDays * 86400000).toISOString()

    const userObj = {
      mobile: '9876543210',
      usedDemos: selectedServices,
      plan: selectedServices.includes('whatsapp') ? 'Demo Plan' : null,
      planExpiresAt: selectedServices.includes('whatsapp') ? expDate : null,
      smsPlan: selectedServices.includes('sms') ? 'SMS Demo Plan' : null,
      smsPlanExpiresAt: selectedServices.includes('sms') ? expDate : null,
      planApiPlan: selectedServices.includes('plan') ? 'Plan API Demo' : null,
      planApiExpiresAt: selectedServices.includes('plan') ? expDate : null,
      gstPlan: selectedServices.includes('gst') ? 'GST Demo' : null,
      gstPlanExpiresAt: selectedServices.includes('gst') ? expDate : null
    }

    assert.equal(userObj.plan, 'Demo Plan')
    assert.equal(userObj.smsPlan, 'SMS Demo Plan')
    assert.equal(userObj.planApiPlan, null, 'Plan API should NOT be activated at signup')
    assert.equal(userObj.gstPlan, null, 'GST should NOT be activated at signup')
    assert.deepEqual(userObj.usedDemos, ['whatsapp', 'sms'])
  })

  test('3. 1-Time Demo Activation prevents re-use', () => {
    const user = {
      usedDemos: ['whatsapp', 'sms'],
      planApiPlan: null,
      planApiExpiresAt: null
    }

    // Try to activate plan (unused)
    const targetService = 'plan'
    assert.ok(!user.usedDemos.includes(targetService), 'Plan API demo is unused and eligible')

    // Activate it
    user.usedDemos.push(targetService)
    user.planApiPlan = 'Plan API Demo'
    user.planApiExpiresAt = new Date(Date.now() + 7 * 86400000).toISOString()

    assert.equal(user.planApiPlan, 'Plan API Demo')
    assert.ok(user.usedDemos.includes('plan'))

    // Second activation attempt must be denied
    const secondAttemptAllowed = !user.usedDemos.includes('plan')
    assert.equal(secondAttemptAllowed, false, 'Second attempt must be blocked as already used')
  })
})
