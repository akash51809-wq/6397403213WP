package com.sms.gateway.call

import android.content.Context
import android.content.SharedPreferences
import androidx.lifecycle.LiveData
import androidx.lifecycle.MutableLiveData
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.sms.gateway.data.model.CallHistoryItem

class CallHistoryStore(context: Context) {

    private val prefs: SharedPreferences =
        context.getSharedPreferences("ers_call_history_store", Context.MODE_PRIVATE)
    private val gson = Gson()
    private val listType = object : TypeToken<MutableList<CallHistoryItem>>() {}.type

    private val _history = MutableLiveData<List<CallHistoryItem>>(loadFromPrefs())
    val history: LiveData<List<CallHistoryItem>> = _history

    @Synchronized
    private fun loadFromPrefs(): MutableList<CallHistoryItem> {
        return try {
            val raw = prefs.getString("call_history_json", null)
            if (raw.isNullOrBlank()) mutableListOf()
            else gson.fromJson<MutableList<CallHistoryItem>>(raw, listType) ?: mutableListOf()
        } catch (e: Exception) {
            mutableListOf()
        }
    }

    @Synchronized
    fun saveRecord(item: CallHistoryItem) {
        val current = loadFromPrefs()
        val idx = current.indexOfFirst { it.callId == item.callId }
        if (idx >= 0) {
            current[idx] = item
        } else {
            current.add(0, item)
        }
        if (current.size > 200) {
            current.subList(200, current.size).clear()
        }
        prefs.edit().putString("call_history_json", gson.toJson(current)).apply()
        _history.postValue(current)
    }

    @Synchronized
    fun getAll(): List<CallHistoryItem> = loadFromPrefs()

    @Synchronized
    fun clear() {
        prefs.edit().remove("call_history_json").apply()
        _history.postValue(emptyList())
    }
}
