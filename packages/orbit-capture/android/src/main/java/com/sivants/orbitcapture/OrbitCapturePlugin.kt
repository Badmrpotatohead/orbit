// ============================================================
// OrbitCapturePlugin — Android Implementation
// ============================================================
// Monitors the device photo library via a ContentObserver on
// MediaStore.Images.Media.EXTERNAL_CONTENT_URI.
//
// Required permissions (add to app's AndroidManifest.xml):
//   <uses-permission android:name="android.permission.READ_MEDIA_IMAGES" />   (API 33+)
//   <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"  (API ≤ 32)
//       android:maxSdkVersion="32" />

package com.sivants.orbitcapture

import android.Manifest
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

private const val PERMISSION_READ_IMAGES = "readImages"
private const val REQUEST_IMAGES_ALIAS   = "readImages"

@CapacitorPlugin(
    name = "OrbitCapture",
    permissions = [
        Permission(
            strings = [Manifest.permission.READ_MEDIA_IMAGES],
            alias   = REQUEST_IMAGES_ALIAS
        ),
        Permission(
            strings = [Manifest.permission.READ_EXTERNAL_STORAGE],
            alias   = "readStorage"
        )
    ]
)
class OrbitCapturePlugin : Plugin() {

    private val uploadQueue by lazy { OrbitUploadQueue.getInstance(context) }
    private var observer: ContentObserver? = null
    private var isMonitoring = false

    // ---- configure --------------------------------------------------------

    @PluginMethod
    fun configure(call: PluginCall) {
        val serverUrl = call.getString("serverUrl") ?: run {
            call.reject("serverUrl is required")
            return
        }

        val config = OrbitCaptureConfig(
            serverUrl    = serverUrl,
            uploadToken  = call.getString("uploadToken"),
            defaultTags  = call.getArray("defaultTags")?.toList<String>() ?: emptyList(),
            defaultSource = call.getString("defaultSource") ?: "photo_library",
            maxQueueSize = call.getInt("maxQueueSize") ?: 200,
            retryBaseMs  = call.getInt("retryBaseMs")  ?: 5_000,
            retryMaxMs   = call.getInt("retryMaxMs")   ?: 300_000,
            maxRetries   = call.getInt("maxRetries")   ?: 10
        )

        uploadQueue.configure(config)
        uploadQueue.setDelegate(object : OrbitUploadQueueDelegate {
            override fun onUploadSuccess(result: Map<String, Any>) {
                val jsResult = mapToJSObject(result)
                notifyListeners("captureUploaded", jsResult)
                notifyListeners("queueStatusChanged", queueStatusToJS())
            }

            override fun onUploadFailure(filename: String, error: String, retryCount: Int) {
                val jsData = JSObject()
                jsData.put("filename",   filename)
                jsData.put("error",      error)
                jsData.put("retryCount", retryCount)
                notifyListeners("uploadFailed", jsData)
                notifyListeners("queueStatusChanged", queueStatusToJS())
            }
        })

        call.resolve()
    }

    // ---- startMonitoring --------------------------------------------------

    @PluginMethod
    fun startMonitoring(call: PluginCall) {
        if (isMonitoring) {
            call.resolve()
            return
        }
        if (!hasMediaPermission()) {
            requestMediaPermission(call)
            return
        }
        doStartMonitoring(call)
    }

    @PermissionCallback
    private fun readImagesPermissionCallback(call: PluginCall) {
        if (hasMediaPermission()) {
            doStartMonitoring(call)
        } else {
            call.reject("Photo library permission denied")
        }
    }

    private fun doStartMonitoring(call: PluginCall) {
        // Snapshot the latest known image ID so we only process NEW additions
        uploadQueue.snapshotLatestImageId(context)

        val handler  = Handler(Looper.getMainLooper())
        val resolver = context.contentResolver

        observer = object : ContentObserver(handler) {
            override fun onChange(selfChange: Boolean, uri: Uri?) {
                onPhotoLibraryChanged(uri)
            }
        }

        resolver.registerContentObserver(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            true,
            observer!!
        )

        isMonitoring = true
        call.resolve()
    }

    // ---- stopMonitoring ---------------------------------------------------

    @PluginMethod
    fun stopMonitoring(call: PluginCall) {
        observer?.let { context.contentResolver.unregisterContentObserver(it) }
        observer     = null
        isMonitoring = false
        call.resolve()
    }

    // ---- getQueueStatus ---------------------------------------------------

    @PluginMethod
    fun getQueueStatus(call: PluginCall) {
        call.resolve(queueStatusToJS())
    }

    // ---- flushQueue -------------------------------------------------------

    @PluginMethod
    fun flushQueue(call: PluginCall) {
        uploadQueue.flush()
        call.resolve()
    }

    // ---- clearFailed ------------------------------------------------------

    @PluginMethod
    fun clearFailed(call: PluginCall) {
        uploadQueue.clearFailed()
        call.resolve()
    }

    // ---- Private: photo change handler ------------------------------------

    private fun onPhotoLibraryChanged(uri: Uri?) {
        // Query MediaStore for images added after our last snapshot ID
        val projection = arrayOf(
            MediaStore.Images.Media._ID,
            MediaStore.Images.Media.DISPLAY_NAME,
            MediaStore.Images.Media.DATE_ADDED,
            MediaStore.Images.Media.DATA
        )

        val lastId    = uploadQueue.getLastSnapshotId()
        val selection = if (lastId > 0L) "${MediaStore.Images.Media._ID} > ?" else null
        val selArgs   = if (lastId > 0L) arrayOf(lastId.toString())           else null

        val sortOrder = "${MediaStore.Images.Media._ID} ASC"

        context.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection,
            selection,
            selArgs,
            sortOrder
        )?.use { cursor ->
            val idCol       = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
            val nameCol     = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME)
            val dateCol     = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_ADDED)

            while (cursor.moveToNext()) {
                val imageId  = cursor.getLong(idCol)
                val name     = cursor.getString(nameCol) ?: "capture_$imageId.jpg"
                val dateAdded = cursor.getLong(dateCol)
                val contentUri = Uri.withAppendedPath(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    imageId.toString()
                )

                uploadQueue.enqueue(
                    contentUri  = contentUri,
                    filename    = name,
                    capturedAtMs = dateAdded * 1000L,
                    mediaId     = imageId
                )
            }
        }
    }

    // ---- Private: helpers -------------------------------------------------

    private fun hasMediaPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.READ_MEDIA_IMAGES
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.READ_EXTERNAL_STORAGE
            ) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun requestMediaPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissionForAlias(REQUEST_IMAGES_ALIAS, call, "readImagesPermissionCallback")
        } else {
            requestPermissionForAlias("readStorage", call, "readImagesPermissionCallback")
        }
    }

    private fun queueStatusToJS(): JSObject {
        val status = uploadQueue.getStatus()
        val js = JSObject()
        js.put("pending",        status.pending)
        js.put("failed",         status.failed)
        js.put("totalProcessed", status.totalProcessed)
        return js
    }

    private fun mapToJSObject(map: Map<String, Any>): JSObject {
        val js = JSObject()
        for ((key, value) in map) {
            when (value) {
                is String  -> js.put(key, value)
                is Int     -> js.put(key, value)
                is Long    -> js.put(key, value)
                is Double  -> js.put(key, value)
                is Boolean -> js.put(key, value)
                null       -> js.put(key, JSObject.NULL)
                else       -> js.put(key, value.toString())
            }
        }
        return js
    }
}
