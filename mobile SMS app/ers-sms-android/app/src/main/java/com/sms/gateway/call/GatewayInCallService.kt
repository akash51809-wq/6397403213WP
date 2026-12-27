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

    override fun onCallAdded(call: Call) {
        super.onCallAdded(call)
        trackedCall = call

        val app = applicationContext as? App ?: return
        app.callGatewayManager.attachTelecomCall(call)

        val callback = object : Call.Callback() {
            override fun onStateChanged(call: Call, state: Int) {
                super.onStateChanged(call, state)
                when (state) {
                    Call.STATE_DIALING, Call.STATE_CONNECTING -> {
                        app.callGatewayManager.onTelecomDialing(call)
                    }
                    Call.STATE_ACTIVE -> {
                        // Exact moment recipient answers the call!
                        app.callGatewayManager.onTelecomCallAnswered(call)
                    }
                    Call.STATE_DISCONNECTED -> {
                        val causeCode = call.details?.disconnectCause?.code ?: -1
                        app.callGatewayManager.onTelecomCallDisconnected(call, causeCode)
                        try { call.unregisterCallback(this) } catch (e: Exception) {}
                        trackedCall = null
                        activeCallback = null
                    }
                }
            }
        }

        activeCallback = callback
        call.registerCallback(callback)

        // Handle initial state if already dialing/active
        when (call.state) {
            Call.STATE_DIALING, Call.STATE_CONNECTING -> app.callGatewayManager.onTelecomDialing(call)
            Call.STATE_ACTIVE -> app.callGatewayManager.onTelecomCallAnswered(call)
        }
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
