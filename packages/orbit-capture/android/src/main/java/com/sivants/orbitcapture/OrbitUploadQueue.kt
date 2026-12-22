// ============================================================
// OrbitUploadQueue — Android Upload Queue
// ============================================================
// Singleton that manages the persistent upload queue.
//
// Persistence: SharedPreferences (queue JSON + config JSON).
// Upload:      OkHttp with multipart/form-data.
// Retry:       exponential backoff, capped at retryMaxMs.
// Image read:  ContentResolver → InputStream → JPEG if needed.

package com.sivants.orbitcapture

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import android.provider.MediaStore
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

data class OrbitCaptureConfig(
    val serverUrl:    String,
    val uploadToken:  String?  = null,
    val defaultTags:  List<String> = emptyList(),
    val defaultSource: String  = "photo_library",
    val maxQueueSize: Int      = 200,
    val retryBaseMs:  Int      = 5_000,
    val retryMaxMs:   Int      = 300_000,
    val maxRetries:   Int      = 10,
)

data class QueueItem(
    val id:          String,
    val contentUri:  String,
    val filename:    String,
    val capturedAt:  String,
    val addedAt:     String,
    val tags:        List<String>,
    val notes:       String,
    val source:      String,
    var retryCount:  Int    = 0,
    var status:      String = "pending",   // "pending" | "failed"
    var lastError:   String? = null,
    var mediaId:     Long   = 0L,
)

data class QueueStatus(
    val pending:        Int,
    val failed:         Int,
    val totalProcessed: Int,
)

// ---------------------------------------------------------------------------
// Delegate
// ---------------------------------------------------------------------------

interface OrbitUploadQueueDelegate {
    fun onUploadSuccess(result: Map<String, Any>)
    fun onUploadFailure(filename: String, error: String, retryCount: Int)
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

class OrbitUploadQueue private constructor(private val context: Context) {

    companion object {
        @Volatile private var instance: OrbitUploadQueue? = null
        fun getInstance(context: Context): OrbitUploadQueue =
            instance ?: synchronized(this) {
                instance ?: OrbitUploadQueue(context.applicationContext).also { instance = it }
            }

        private const val PREFS_NAME   = "OrbitCaptureQueue_v1"
        private const val KEY_QUEUE    = "queue"
        private const val KEY_CONFIG   = "config"
        private const val KEY_LAST_ID  = "lastSnapshotId"
        private const val KEY_TOTAL    = "totalProcessed"
    }

    private val prefs: SharedPreferences = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    @Volatile private var config: OrbitCaptureConfig? = null
    private var delegate: OrbitUploadQueueDelegate? = null
    private val activeIds = ConcurrentHashMap.newKeySet<String>()

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    init {
        loadConfig()
        resumeQueue()
    }

    // ---- Public API -------------------------------------------------------

    fun configure(cfg: OrbitCaptureConfig) {
        config = cfg
        saveConfig(cfg)
        processQueue()
    }

    fun setDelegate(d: OrbitUploadQueueDelegate) {
        delegate = d
    }

    fun snapshotLatestImageId(ctx: Context) {
        val cursor = ctx.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            arrayOf(MediaStore.Images.Media._ID),
            null, null,
            "${MediaStore.Images.Media._ID} DESC LIMIT 1"
        )
        cursor?.use {
            if (it.moveToFirst()) {
                val id = it.getLong(it.getColumnIndexOrThrow(MediaStore.Images.Media._ID))
                prefs.edit().putLong(KEY_LAST_ID, id).apply()
            }
        }
    }

    fun getLastSnapshotId(): Long = prefs.getLong(KEY_LAST_ID, 0L)

    fun enqueue(contentUri: Uri, filename: String, capturedAtMs: Long, mediaId: Long) {
        val cfg   = config ?: return
        val items = loadQueue().toMutableList()

        // Deduplicate by mediaId
        if (items.any { it.mediaId == mediaId }) return

        val capturedAt = isoTimestamp(capturedAtMs)
        val item = QueueItem(
            id         = UUID.randomUUID().toString(),
            contentUri = contentUri.toString(),
            filename   = filename,
            capturedAt = capturedAt,
            addedAt    = isoTimestamp(System.currentTimeMillis()),
            tags       = cfg.defaultTags,
            notes      = "",
            source     = cfg.defaultSource,
            mediaId    = mediaId,
        )

        items.add(item)

        // Enforce max queue size
        while (items.size > cfg.maxQueueSize) {
            val idx = items.indexOfFirst { it.status == "pending" }
            if (idx != -1) items.removeAt(idx) else break
        }

        saveQueue(items)

        // Update snapshot ID
        if (mediaId > getLastSnapshotId()) {
            prefs.edit().putLong(KEY_LAST_ID, mediaId).apply()
        }

        scheduleItem(item.id, 0L)
    }

    fun flush() {
        val items = loadQueue().toMutableList()
        var changed = false
        for (item in items) {
            if (item.status == "failed") {
                item.status     = "pending"
                item.retryCount = 0
                item.lastError  = null
                changed = true
            }
        }
        if (changed) saveQueue(items)
        processQueue()
    }

    fun clearFailed() {
        val items = loadQueue().filter { it.status != "failed" }
        saveQueue(items)
    }

    fun getStatus(): QueueStatus {
        val items = loadQueue()
        return QueueStatus(
            pending        = items.count { it.status == "pending" },
            failed         = items.count { it.status == "failed" },
            totalProcessed = prefs.getInt(KEY_TOTAL, 0),
        )
    }

    // ---- Private: scheduling ----------------------------------------------

    private fun resumeQueue() {
        val items = loadQueue()
        var delayMs = 0L
        for (item in items) {
            if (item.status == "pending") {
                scheduleItem(item.id, delayMs)
                delayMs += 200L
            }
        }
    }

    private fun processQueue() {
        val items = loadQueue()
        for (item in items) {
            if (item.status == "pending" && !activeIds.contains(item.id)) {
                scheduleItem(item.id, 0L)
            }
        }
    }

    private fun scheduleItem(id: String, delayMs: Long) {
        if (!activeIds.add(id)) return  // already scheduled
        scope.launch {
            if (delayMs > 0) delay(delayMs)
            uploadItem(id)
        }
    }

    // ---- Private: upload --------------------------------------------------

    private suspend fun uploadItem(id: String) {
        val items = loadQueue().toMutableList()
        val idx   = items.indexOfFirst { it.id == id }
        if (idx == -1) { activeIds.remove(id); return }

        val item = items[idx]
        if (item.status != "pending") { activeIds.remove(id); return }

        val cfg = config
        if (cfg == null || cfg.serverUrl.isEmpty()) {
            activeIds.remove(id)
            // Retry after base delay when config arrives
            scheduleItem(id, 5_000L)
            return
        }

        try {
            val imageBytes = readImageBytes(Uri.parse(item.contentUri))
                ?: throw Exception("Could not read image from ${item.contentUri}")

            val result = performUpload(item, imageBytes, cfg)

            // Success
            val mutableItems = loadQueue().toMutableList()
            mutableItems.removeAll { it.id == id }
            saveQueue(mutableItems)

            val total = prefs.getInt(KEY_TOTAL, 0) + 1
            prefs.edit().putInt(KEY_TOTAL, total).apply()

            activeIds.remove(id)
            delegate?.onUploadSuccess(result)

        } catch (e: Exception) {
            val error = e.message ?: "Unknown error"
            val mutableItems = loadQueue().toMutableList()
            val failIdx = mutableItems.indexOfFirst { it.id == id }
            if (failIdx == -1) { activeIds.remove(id); return }

            mutableItems[failIdx].retryCount++
            mutableItems[failIdx].lastError = error
            val retryCount = mutableItems[failIdx].retryCount

            if (retryCount >= (cfg?.maxRetries ?: 10)) {
                mutableItems[failIdx].status = "failed"
                saveQueue(mutableItems)
                activeIds.remove(id)
                delegate?.onUploadFailure(item.filename, error, retryCount)
            } else {
                saveQueue(mutableItems)
                activeIds.remove(id)
                delegate?.onUploadFailure(item.filename, error, retryCount)
                val base = cfg?.retryBaseMs?.toLong() ?: 5_000L
                val maxMs = cfg?.retryMaxMs?.toLong() ?: 300_000L
                val backoff = minOf(base * (1L shl (retryCount - 1)), maxMs)
                scheduleItem(id, backoff)
            }
        }
    }

    private suspend fun performUpload(
        item: QueueItem,
        imageBytes: ByteArray,
        cfg: OrbitCaptureConfig,
    ): Map<String, Any> = withContext(Dispatchers.IO) {
        val url = cfg.serverUrl.trimEnd('/') + "/api/captures/upload"

        val imageMediaType = "image/jpeg".toMediaType()
        val multipart = MultipartBody.Builder().setType(MultipartBody.FORM).apply {
            addFormDataPart("file", item.filename, imageBytes.toRequestBody(imageMediaType))
            if (item.tags.isNotEmpty()) addFormDataPart("tags", item.tags.joinToString(","))
            addFormDataPart("source",     item.source)
            addFormDataPart("capturedAt", item.capturedAt)
            if (item.notes.isNotEmpty()) addFormDataPart("notes", item.notes)
        }.build()

        val requestBuilder = Request.Builder().url(url).post(multipart)
        if (!cfg.uploadToken.isNullOrEmpty()) {
            requestBuilder.addHeader("Authorization", "Bearer ${cfg.uploadToken}")
        }

        val response = httpClient.newCall(requestBuilder.build()).execute()
        response.use { resp ->
            if (!resp.isSuccessful) {
                val body = resp.body?.string() ?: resp.message
                throw Exception("HTTP ${resp.code}: $body")
            }
            val bodyStr = resp.body?.string() ?: throw Exception("Empty response body")
            jsonToMap(JSONObject(bodyStr))
        }
    }

    // ---- Private: image reading -------------------------------------------

    private fun readImageBytes(uri: Uri): ByteArray? {
        return try {
            context.contentResolver.openInputStream(uri)?.use { stream ->
                stream.readBytes()
            }
        } catch (e: Exception) {
            null
        }
    }

    // ---- Private: persistence ---------------------------------------------

    private fun loadQueue(): List<QueueItem> {
        val raw = prefs.getString(KEY_QUEUE, null) ?: return emptyList()
        return try {
            val array = JSONArray(raw)
            (0 until array.length()).map { jsonToQueueItem(array.getJSONObject(it)) }
        } catch (e: Exception) {
            emptyList()
        }
    }

    private fun saveQueue(items: List<QueueItem>) {
        val array = JSONArray()
        items.forEach { array.put(queueItemToJson(it)) }
        prefs.edit().putString(KEY_QUEUE, array.toString()).apply()
    }

    private fun loadConfig() {
        val raw = prefs.getString(KEY_CONFIG, null) ?: return
        try {
            val obj = JSONObject(raw)
            val tags = mutableListOf<String>()
            val tagsArray = obj.optJSONArray("defaultTags")
            if (tagsArray != null) {
                for (i in 0 until tagsArray.length()) tags.add(tagsArray.getString(i))
            }
            config = OrbitCaptureConfig(
                serverUrl    = obj.getString("serverUrl"),
                uploadToken  = obj.optString("uploadToken").takeIf { it.isNotEmpty() },
                defaultTags  = tags,
                defaultSource = obj.optString("defaultSource", "photo_library"),
                maxQueueSize = obj.optInt("maxQueueSize", 200),
                retryBaseMs  = obj.optInt("retryBaseMs",  5_000),
                retryMaxMs   = obj.optInt("retryMaxMs",   300_000),
                maxRetries   = obj.optInt("maxRetries",   10),
            )
        } catch (_: Exception) { /* corrupt — ignore */ }
    }

    private fun saveConfig(cfg: OrbitCaptureConfig) {
        val obj = JSONObject().apply {
            put("serverUrl",    cfg.serverUrl)
            put("uploadToken",  cfg.uploadToken ?: "")
            put("defaultTags",  JSONArray(cfg.defaultTags))
            put("defaultSource", cfg.defaultSource)
            put("maxQueueSize", cfg.maxQueueSize)
            put("retryBaseMs",  cfg.retryBaseMs)
            put("retryMaxMs",   cfg.retryMaxMs)
            put("maxRetries",   cfg.maxRetries)
        }
        prefs.edit().putString(KEY_CONFIG, obj.toString()).apply()
    }

    // ---- Private: JSON helpers --------------------------------------------

    private fun queueItemToJson(item: QueueItem): JSONObject = JSONObject().apply {
        put("id",          item.id)
        put("contentUri",  item.contentUri)
        put("filename",    item.filename)
        put("capturedAt",  item.capturedAt)
        put("addedAt",     item.addedAt)
        put("tags",        JSONArray(item.tags))
        put("notes",       item.notes)
        put("source",      item.source)
        put("retryCount",  item.retryCount)
        put("status",      item.status)
        put("lastError",   item.lastError ?: JSONObject.NULL)
        put("mediaId",     item.mediaId)
    }

    private fun jsonToQueueItem(obj: JSONObject): QueueItem {
        val tagsArray = obj.optJSONArray("tags")
        val tags = if (tagsArray != null) {
            (0 until tagsArray.length()).map { tagsArray.getString(it) }
        } else emptyList()

        return QueueItem(
            id         = obj.getString("id"),
            contentUri = obj.getString("contentUri"),
            filename   = obj.getString("filename"),
            capturedAt = obj.getString("capturedAt"),
            addedAt    = obj.getString("addedAt"),
            tags       = tags,
            notes      = obj.optString("notes", ""),
            source     = obj.optString("source", "photo_library"),
            retryCount = obj.optInt("retryCount", 0),
            status     = obj.optString("status", "pending"),
            lastError  = obj.optString("lastError").takeIf { it.isNotEmpty() && it != "null" },
            mediaId    = obj.optLong("mediaId", 0L),
        )
    }

    private fun jsonToMap(obj: JSONObject): Map<String, Any> {
        val map = mutableMapOf<String, Any>()
        obj.keys().forEach { key ->
            when (val value = obj.get(key)) {
                is JSONObject -> map[key] = jsonToMap(value)
                is JSONArray  -> map[key] = value.toString()
                JSONObject.NULL -> { /* omit null values */ }
                else          -> map[key] = value
            }
        }
        return map
    }

    private fun isoTimestamp(millis: Long): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        sdf.timeZone = java.util.TimeZone.getTimeZone("UTC")
        return sdf.format(Date(millis))
    }
}
