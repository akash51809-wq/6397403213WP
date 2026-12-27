package com.sms.gateway.data.model

import com.google.gson.annotations.SerializedName

enum class CallOutcome {
    QUEUED,
    DIALING,
    RINGING,
    ANSWERED,
    BUSY,
    REJECTED,
    NO_ANSWER,
    ENDED,
    FAILED,
    RETRY_SCHEDULED,
    CANCELLED
}

data class CallRequest(
    val callId: String,
    val phoneNumber: String,
    val simSlot: Int = -1, // -1 = Auto, 0 = SIM 1, 1 = SIM 2
    val maxRetries: Int = 0,
    val retryCount: Int = 0,
    val timeoutSec: Int = 35,
    val audioUrl: String = "",
    val voiceText: String = "",
    val createdAt: Long = System.currentTimeMillis()
)

data class CallHistoryItem(
    @SerializedName("callId") val callId: String,
    @SerializedName("phoneNumber") val phoneNumber: String,
    @SerializedName("simSlot") val simSlot: Int,
    @SerializedName("status") val status: String,
    @SerializedName("durationSec") val durationSec: Int = 0,
    @SerializedName("attempt") val attempt: Int = 1,
    @SerializedName("maxRetries") val maxRetries: Int = 1,
    @SerializedName("startedAt") val startedAt: Long = System.currentTimeMillis(),
    @SerializedName("endedAt") val endedAt: Long = 0L,
    @SerializedName("error") val error: String? = null
)

data class MakeCallCommand(
    @SerializedName("callId") val callId: String? = null,
    @SerializedName("phoneNumber") val phoneNumber: String? = null,
    @SerializedName("simSlot") val simSlot: Int? = null, // 0 = SIM 1, 1 = SIM 2, null/-1 = Auto
    @SerializedName("maxRetries") val maxRetries: Int? = null,
    @SerializedName("timeoutSec") val timeoutSec: Int? = null,
    @SerializedName("audioUrl") val audioUrl: String? = null,
    @SerializedName("voiceText") val voiceText: String? = null
)

data class CancelCallCommand(
    @SerializedName("callId") val callId: String? = null
)

data class CallStatusPayload(
    @SerializedName("callId") val callId: String,
    @SerializedName("deviceId") val deviceId: String,
    @SerializedName("phoneNumber") val phoneNumber: String,
    @SerializedName("simSlot") val simSlot: Int,
    @SerializedName("status") val status: String,
    @SerializedName("durationSec") val durationSec: Int = 0,
    @SerializedName("attempt") val attempt: Int = 1,
    @SerializedName("maxRetries") val maxRetries: Int = 1,
    @SerializedName("error") val error: String? = null,
    @SerializedName("timestamp") val timestamp: Long = System.currentTimeMillis()
)
