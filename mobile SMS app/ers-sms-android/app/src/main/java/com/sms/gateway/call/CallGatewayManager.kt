package com.sms.gateway.call

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.CallLog
import android.telecom.TelecomManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.core.app.ActivityCompat
import com.sms.gateway.App
import com.sms.gateway.data.model.CallHistoryItem
import com.sms.gateway.data.model.CallOutcome
import com.sms.gateway.data.model.CallRequest
import com.sms.gateway.data.model.SmsItem
import com.sms.gateway.data.model.SmsStatus
import com.sms.gateway.data.model.SmsType
import java.util.ArrayDeque

class CallGatewayManager(private val context: Context) {

    private val handler = Handler(Looper.getMainLooper())
    private val callQueue = ArrayDeque<CallRequest>()

    private var activeCall: CallRequest? = null
    private var activeSimSlot: Int = 0
    private var dialStartedAt: Long = 0L
    private var sawOffhook: Boolean = false
    private var timeoutRunnable: Runnable? = null
    private var isListening: Boolean = false

    private var roundRobinSim = 0

    private val telephonyManager: TelephonyManager? by lazy {
        context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
    }

    @Suppress("DEPRECATION")
    private var legacyPhoneStateListener: PhoneStateListener? = null
    private var modernCallStateCallback: Any? = null

    @Synchronized
    fun getQueueSize(): Int = callQueue.size + (if (activeCall != null) 1 else 0)

    @Synchronized
    fun enqueueCall(request: CallRequest) {
        val app = context.applicationContext as App
        if (!app.preferences.isCallingEnabled || app.preferences.callSimPreference == -2) {
            emitAndRecord(
                call = request,
                simSlot = 0,
                outcome = CallOutcome.FAILED,
                durationSec = 0,
                error = "Calling Gateway disabled on this device"
            )
            return
        }

        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            emitAndRecord(
                call = request,
                simSlot = 0,
                outcome = CallOutcome.FAILED,
                durationSec = 0,
                error = "CALL_PHONE permission not granted on device"
            )
            return
        }

        callQueue.addLast(request)
        emitStatusOnly(request, resolveTargetSim(request.simSlot), CallOutcome.QUEUED.name, 0, null)
        App.addLog(
            SmsItem(
                id = request.callId,
                address = "[CALL] ${request.phoneNumber}",
                message = "कॉल कतार में जोड़ी गई (Queue: ${callQueue.size})",
                type = SmsType.SENT,
                simSlot = resolveTargetSim(request.simSlot),
                status = SmsStatus.PENDING
            )
        )

        if (activeCall == null) {
            processNextInQueue()
        }
    }

    @Synchronized
    fun cancelCall(callId: String): Boolean {
        val removed = callQueue.removeAll { it.callId == callId }
        if (removed) {
            val dummy = CallRequest(callId = callId, phoneNumber = "")
            emitStatusOnly(dummy, 0, CallOutcome.CANCELLED.name, 0, "Cancelled from server")
            return true
        }
        return false
    }

    private fun resolveTargetSim(requestedSlot: Int): Int {
        val app = context.applicationContext as App
        val pref = app.preferences.callSimPreference
        return when (pref) {
            0 -> 0
            1 -> 1
            else -> {
                if (requestedSlot == 0 || requestedSlot == 1) requestedSlot
                else {
                    val next = roundRobinSim
                    roundRobinSim = if (roundRobinSim == 0) 1 else 0
                    next
                }
            }
        }
    }

    @Synchronized
    private fun processNextInQueue() {
        if (activeCall != null || callQueue.isEmpty()) return

        val next = callQueue.removeFirst()
        activeCall = next
        activeSimSlot = resolveTargetSim(next.simSlot)
        dialStartedAt = System.currentTimeMillis()
        sawOffhook = false

        ensureCallStateListener()
        initiateOutgoingCall(next, activeSimSlot)
    }

    @SuppressLint("MissingPermission")
    private fun initiateOutgoingCall(request: CallRequest, targetSimSlot: Int) {
        val app = context.applicationContext as App
        try {
            emitStatusOnly(request, targetSimSlot, CallOutcome.DIALING.name, 0, null)

            val uri = Uri.fromParts("tel", request.phoneNumber, null)
            var placed = false

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val telecomManager = context.getSystemService(Context.TELECOM_SERVICE) as? TelecomManager
                val phoneAccountHandle = app.simManager.getPhoneAccountHandleForSlot(targetSimSlot)
                if (telecomManager != null && ActivityCompat.checkSelfPermission(context, Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED) {
                    val extras = Bundle()
                    if (phoneAccountHandle != null) {
                        extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, phoneAccountHandle)
                    }
                    telecomManager.placeCall(uri, extras)
                    placed = true
                }
            }

            if (!placed) {
                val callIntent = Intent(Intent.ACTION_CALL, uri).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    putExtra("com.android.phone.extra.slot", targetSimSlot)
                    putExtra("simSlot", targetSimSlot)
                }
                context.startActivity(callIntent)
            }

            // Schedule ring/no-answer timeout
            timeoutRunnable?.let { handler.removeCallbacks(it) }
            val timeoutMs = (request.timeoutSec.coerceIn(10, 90)) * 1000L
            val runnable = Runnable {
                handleCallTimeout(request.callId)
            }
            timeoutRunnable = runnable
            handler.postDelayed(runnable, timeoutMs)

        } catch (e: Exception) {
            completeActiveCall(CallOutcome.FAILED, 0, e.message ?: "Call initiation failed")
        }
    }

    private fun handleCallTimeout(callId: String) {
        synchronized(this) {
            val current = activeCall ?: return
            if (current.callId != callId) return
            // If call is still ringing/unresolved after timeout, check CallLog or mark NO_ANSWER
            val duration = queryRecentOutgoingDuration(current.phoneNumber, dialStartedAt)
            if (duration > 0) {
                completeActiveCall(CallOutcome.ANSWERED, duration, null)
            } else {
                completeActiveCall(CallOutcome.NO_ANSWER, 0, "Ring timeout reached (${current.timeoutSec}s)")
            }
        }
    }

    private fun ensureCallStateListener() {
        if (isListening) return
        val tm = telephonyManager ?: return
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) != PackageManager.PERMISSION_GRANTED) {
            return
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val cb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) {
                        handleTelephonyState(state)
                    }
                }
                tm.registerTelephonyCallback(context.mainExecutor, cb)
                modernCallStateCallback = cb
            } else {
                @Suppress("DEPRECATION")
                val listener = object : PhoneStateListener() {
                    @Deprecated("Deprecated in Java")
                    override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                        handleTelephonyState(state)
                    }
                }
                @Suppress("DEPRECATION")
                tm.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
                legacyPhoneStateListener = listener
            }
            isListening = true
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    private fun handleTelephonyState(state: Int) {
        val current = activeCall ?: return
        when (state) {
            TelephonyManager.CALL_STATE_OFFHOOK -> {
                if (!sawOffhook) {
                    sawOffhook = true
                    emitStatusOnly(current, activeSimSlot, CallOutcome.RINGING.name, 0, null)
                }
            }
            TelephonyManager.CALL_STATE_IDLE -> {
                if (sawOffhook) {
                    // Wait 650ms so Android flushes CallLog.Calls duration before reading
                    val callIdSnapshot = current.callId
                    handler.postDelayed({
                        synchronized(this) {
                            val stillActive = activeCall ?: return@postDelayed
                            if (stillActive.callId != callIdSnapshot) return@postDelayed

                            val elapsedMs = System.currentTimeMillis() - dialStartedAt
                            val durationSec = queryRecentOutgoingDuration(stillActive.phoneNumber, dialStartedAt)
                            val outcome = when {
                                durationSec > 0 -> CallOutcome.ANSWERED
                                elapsedMs < 8000L -> CallOutcome.BUSY
                                elapsedMs >= (stillActive.timeoutSec - 3) * 1000L -> CallOutcome.NO_ANSWER
                                else -> CallOutcome.REJECTED
                            }
                            completeActiveCall(outcome, durationSec, null)
                        }
                    }, 650L)
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun queryRecentOutgoingDuration(phoneNumber: String, sinceMillis: Long): Int {
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.READ_CALL_LOG) != PackageManager.PERMISSION_GRANTED) {
            return 0
        }
        return try {
            val cleanTarget = phoneNumber.replace(Regex("\\D"), "").takeLast(10)
            val projection = arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.TYPE, CallLog.Calls.DATE, CallLog.Calls.DURATION)
            val cursor = context.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                projection,
                "${CallLog.Calls.DATE} >= ?",
                arrayOf((sinceMillis - 5000L).toString()),
                "${CallLog.Calls.DATE} DESC"
            )
            cursor?.use {
                while (it.moveToNext()) {
                    val type = it.getInt(it.getColumnIndexOrThrow(CallLog.Calls.TYPE))
                    if (type != CallLog.Calls.OUTGOING_TYPE) continue
                    val num = (it.getString(it.getColumnIndexOrThrow(CallLog.Calls.NUMBER)) ?: "").replace(Regex("\\D"), "")
                    if (cleanTarget.isEmpty() || num.endsWith(cleanTarget)) {
                        return it.getInt(it.getColumnIndexOrThrow(CallLog.Calls.DURATION))
                    }
                }
            }
            0
        } catch (e: Exception) {
            0
        }
    }

    @Synchronized
    private fun completeActiveCall(outcome: CallOutcome, durationSec: Int, error: String?) {
        timeoutRunnable?.let { handler.removeCallbacks(it) }
        timeoutRunnable = null

        val call = activeCall ?: return
        val simUsed = activeSimSlot
        activeCall = null
        sawOffhook = false

        emitAndRecord(call, simUsed, outcome, durationSec, error)

        val shouldRetry = (outcome == CallOutcome.BUSY || outcome == CallOutcome.REJECTED ||
            outcome == CallOutcome.NO_ANSWER || outcome == CallOutcome.FAILED) &&
            call.retryCount < call.maxRetries

        if (shouldRetry) {
            val retryReq = call.copy(retryCount = call.retryCount + 1)
            emitStatusOnly(retryReq, simUsed, CallOutcome.RETRY_SCHEDULED.name, 0, "Auto retry scheduled (${retryReq.retryCount}/${retryReq.maxRetries})")
            handler.postDelayed({
                synchronized(this) {
                    callQueue.addLast(retryReq)
                    if (activeCall == null) {
                        processNextInQueue()
                    }
                }
            }, 4000L)
        } else {
            handler.postDelayed({
                processNextInQueue()
            }, 1500L)
        }
    }

    private fun emitStatusOnly(call: CallRequest, simSlot: Int, status: String, durationSec: Int, error: String?) {
        val app = context.applicationContext as App
        app.socketManager.emitCallStatus(
            callId = call.callId,
            phoneNumber = call.phoneNumber,
            simSlot = simSlot,
            status = status,
            durationSec = durationSec,
            attempt = call.retryCount + 1,
            maxRetries = call.maxRetries,
            error = error
        )
    }

    private fun emitAndRecord(call: CallRequest, simSlot: Int, outcome: CallOutcome, durationSec: Int, error: String?) {
        val app = context.applicationContext as App
        val now = System.currentTimeMillis()
        emitStatusOnly(call, simSlot, outcome.name, durationSec, error)

        val historyItem = CallHistoryItem(
            callId = call.callId,
            phoneNumber = call.phoneNumber,
            simSlot = simSlot,
            status = outcome.name,
            durationSec = durationSec,
            attempt = call.retryCount + 1,
            maxRetries = call.maxRetries,
            startedAt = dialStartedAt.takeIf { it > 0 } ?: call.createdAt,
            endedAt = now,
            error = error
        )
        app.callHistoryStore.saveRecord(historyItem)

        val logStatus = if (outcome == CallOutcome.ANSWERED || outcome == CallOutcome.ENDED) SmsStatus.DELIVERED else SmsStatus.FAILED
        App.addLog(
            SmsItem(
                id = call.callId,
                address = "[CALL] ${call.phoneNumber}",
                message = "SIM ${simSlot + 1} · ${outcome.name}${if (durationSec > 0) " (${durationSec}s)" else ""}${if (!error.isNullOrBlank()) " · $error" else ""}",
                type = SmsType.SENT,
                simSlot = simSlot,
                status = logStatus,
                failureReason = error
            )
        )
    }
}
