package com.sms.gateway.call

import android.os.Build
import android.telecom.Call
import android.telecom.InCallService
import androidx.annotation.RequiresApi
import com.sms.gateway.App

@RequiresApi(Build.VERSION_CODES.M)
class GatewayInCallService : InCallService() {

    private var activeCallback: Call.Callback? = null
    private var trackedCall: Call? = null

    private fun evaluateCallState(app: App, call: Call, state: Int) {
        when (state) {
            Call.STATE_DIALING, Call.STATE_CONNECTING -> {
                app.callGatewayManager.onTelecomDialing(call)
            }
            Call.STATE_ACTIVE -> {
                val connectTime = call.details?.connectTimeMillis ?: 0L
                if (connectTime > 0L) {
                    app.callGatewayManager.onTelecomCallAnswered(call)
                } else {
                    // Early media (Caller Tune / 183 Progress) - still waiting for real pickup
                    app.callGatewayManager.onTelecomDialing(call)
                }
            }
            Call.STATE_DISCONNECTED -> {
                val causeCode = call.details?.disconnectCause?.code ?: -1
                app.callGatewayManager.onTelecomCallDisconnected(call, causeCode)
            }
        }
    }

    override fun onCallAdded(call: Call) {
        super.onCallAdded(call)
        trackedCall = call

        val app = applicationContext as? App ?: return
        app.callGatewayManager.attachTelecomCall(call)

        val callback = object : Call.Callback() {
            override fun onStateChanged(call: Call, state: Int) {
                super.onStateChanged(call, state)
                evaluateCallState(app, call, state)
                if (state == Call.STATE_DISCONNECTED) {
                    try { call.unregisterCallback(this) } catch (e: Exception) {}
                    trackedCall = null
                    activeCallback = null
                }
            }

            override fun onDetailsChanged(call: Call, details: Call.Details) {
                super.onDetailsChanged(call, details)
                @Suppress("DEPRECATION")
                if (call.state == Call.STATE_ACTIVE && details.connectTimeMillis > 0L) {
                    app.callGatewayManager.onTelecomCallAnswered(call)
                }
            }
        }

        activeCallback = callback
        call.registerCallback(callback)

        @Suppress("DEPRECATION")
        evaluateCallState(app, call, call.state)
    }

    override fun onCallRemoved(call: Call) {
        super.onCallRemoved(call)
        activeCallback?.let {
            try { call.unregisterCallback(it) } catch (e: Exception) {}
        }
        if (trackedCall == call) {
            trackedCall = null
            activeCallback = null
        }
    }
}
