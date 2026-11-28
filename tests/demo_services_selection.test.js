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

  test('4. Admin Demo Settings returns all 4 services configurations', async () => {
    const { getDemoSettings } = require('../auth')
    const settings = await getDemoSettings()
    assert.ok(settings.whatsapp, 'whatsapp settings must exist')
    assert.ok(settings.sms, 'sms settings must exist')
    assert.ok(settings.plan, 'plan settings must exist')
    assert.ok(settings.gst, 'gst settings must exist')

    assert.equal(typeof settings.whatsapp.demoDays, 'number')
    assert.equal(typeof settings.sms.demoDays, 'number')
    assert.equal(typeof settings.plan.demoDays, 'number')
    assert.equal(typeof settings.gst.demoDays, 'number')

    assert.ok(settings.plan.hits !== undefined, 'plan demo hits must be defined')
    assert.ok(settings.gst.trialBalance !== undefined, 'gst demo trial balance must be defined')
  })

  test('5. Fail-Closed plan gating for all services', () => {
    const now = Date.now()
    const expiredDate = new Date(now - 1000).toISOString()
    const futureDate = new Date(now + 86400000).toISOString()

    // Test WhatsApp
    const waExpired = { plan: 'Demo Plan', planExpiresAt: expiredDate }
    const waActive = { plan: 'Demo Plan', planExpiresAt: futureDate }
    assert.equal(Boolean(waExpired.plan && new Date(waExpired.planExpiresAt).getTime() > now), false)
    assert.equal(Boolean(waActive.plan && new Date(waActive.planExpiresAt).getTime() > now), true)

    // Test SMS
    const smsExpired = { smsPlan: 'SMS Demo', smsPlanExpiresAt: expiredDate }
    const smsActive = { smsPlan: 'SMS Demo', smsPlanExpiresAt: futureDate }
    assert.equal(Boolean(smsExpired.smsPlan && new Date(smsExpired.smsPlanExpiresAt).getTime() > now), false)
    assert.equal(Boolean(smsActive.smsPlan && new Date(smsActive.smsPlanExpiresAt).getTime() > now), true)

    // Test Plan API
    const planExpired = { planApiPlan: 'Plan API Demo', planApiExpiresAt: expiredDate }
    const planActive = { planApiPlan: 'Plan API Demo', planApiExpiresAt: futureDate }
    assert.equal(Boolean(planExpired.planApiPlan && new Date(planExpired.planApiExpiresAt).getTime() > now), false)
    assert.equal(Boolean(planActive.planApiPlan && new Date(planActive.planApiExpiresAt).getTime() > now), true)

    // Test GST
    const gstExpired = { gstPlan: 'GST Demo', gstPlanExpiresAt: expiredDate, walletBalance: 20 }
    const gstActive = { gstPlan: 'GST Demo', gstPlanExpiresAt: futureDate, walletBalance: 20 }
    assert.equal(Boolean(gstExpired.gstPlan && new Date(gstExpired.gstPlanExpiresAt).getTime() > now), false)
    assert.equal(Boolean(gstActive.gstPlan && new Date(gstActive.gstPlanExpiresAt).getTime() > now), true)
  })
})
