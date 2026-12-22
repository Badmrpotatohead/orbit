// ============================================================
// OrbitCapturePlugin — iOS Implementation
// ============================================================
// Monitors the photo library via PHPhotoLibraryChangeObserver.
// New photos are enqueued and uploaded to the Orbit server
// via OrbitUploadQueue (URLSession background transfers).
//
// Required Info.plist keys:
//   NSPhotoLibraryUsageDescription — "OrbitCapture monitors your photo
//     library to automatically sync captures to your Orbit server."

import Capacitor
import Photos
import UIKit

// MARK: - Plugin

@objc(OrbitCapturePlugin)
public class OrbitCapturePlugin: CAPPlugin {

    private let queue = OrbitUploadQueue.shared
    private var isRegistered = false

    // ---- configure --------------------------------------------------------

    @objc func configure(_ call: CAPPluginCall) {
        guard let serverUrl = call.getString("serverUrl"), !serverUrl.isEmpty else {
            call.reject("serverUrl is required")
            return
        }

        var config = OrbitCaptureConfig()
        config.serverUrl    = serverUrl
        config.uploadToken  = call.getString("uploadToken")
        config.defaultTags  = call.getArray("defaultTags", String.self) ?? []
        config.defaultSource = call.getString("defaultSource") ?? "photo_library"
        config.maxQueueSize = call.getInt("maxQueueSize") ?? 200
        config.retryBaseMs  = call.getInt("retryBaseMs")  ?? 5_000
        config.retryMaxMs   = call.getInt("retryMaxMs")   ?? 300_000
        config.maxRetries   = call.getInt("maxRetries")   ?? 10

        queue.configure(config)
        queue.delegate = self

        call.resolve()
    }

    // ---- startMonitoring --------------------------------------------------

    @objc func startMonitoring(_ call: CAPPluginCall) {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        switch status {
        case .authorized, .limited:
            registerObserver()
            call.resolve()
        case .notDetermined:
            PHPhotoLibrary.requestAuthorization(for: .readWrite) { [weak self] granted in
                if granted == .authorized || granted == .limited {
                    self?.registerObserver()
                    call.resolve()
                } else {
                    call.reject("Photo library permission denied")
                }
            }
        case .denied, .restricted:
            call.reject("Photo library access denied — grant permission in Settings")
        @unknown default:
            call.reject("Unknown photo library authorization status")
        }
    }

    // ---- stopMonitoring ---------------------------------------------------

    @objc func stopMonitoring(_ call: CAPPluginCall) {
        if isRegistered {
            PHPhotoLibrary.shared().unregisterChangeObserver(self)
            isRegistered = false
        }
        call.resolve()
    }

    // ---- getQueueStatus ---------------------------------------------------

    @objc func getQueueStatus(_ call: CAPPluginCall) {
        let status = queue.status()
        call.resolve([
            "pending":        status.pending,
            "failed":         status.failed,
            "totalProcessed": status.totalProcessed,
        ])
    }

    // ---- flushQueue -------------------------------------------------------

    @objc func flushQueue(_ call: CAPPluginCall) {
        queue.flush()
        call.resolve()
    }

    // ---- clearFailed ------------------------------------------------------

    @objc func clearFailed(_ call: CAPPluginCall) {
        queue.clearFailed()
        call.resolve()
    }

    // ---- Private ----------------------------------------------------------

    private func registerObserver() {
        guard !isRegistered else { return }
        isRegistered = true
        // Snapshot the current assets so we can detect NEW additions
        queue.snapshotCurrentAssets()
        PHPhotoLibrary.shared().register(self)
    }
}

// MARK: - PHPhotoLibraryChangeObserver

extension OrbitCapturePlugin: PHPhotoLibraryChangeObserver {

    public func photoLibraryDidChange(_ changeInstance: PHChange) {
        guard let fetchResult = queue.currentFetchResult,
              let details = changeInstance.changeDetails(for: fetchResult) else {
            // The fetch result itself changed — refresh snapshot
            queue.snapshotCurrentAssets()
            return
        }

        // Update our reference to the new fetch result
        queue.updateFetchResult(details.fetchResultAfterChanges)

        // Only care about inserted assets (new photos)
        let inserted = details.insertedObjects
        guard !inserted.isEmpty else { return }

        for asset in inserted {
            guard asset.mediaType == .image else { continue }
            queue.enqueue(asset: asset)
        }
    }
}

// MARK: - OrbitUploadQueueDelegate

extension OrbitCapturePlugin: OrbitUploadQueueDelegate {

    func uploadDidSucceed(result: [String: Any]) {
        notifyListeners("captureUploaded", data: result)
        let status = queue.status()
        notifyListeners("queueStatusChanged", data: [
            "pending":        status.pending,
            "failed":         status.failed,
            "totalProcessed": status.totalProcessed,
        ])
    }

    func uploadDidFail(filename: String, error: String, retryCount: Int) {
        notifyListeners("uploadFailed", data: [
            "filename":   filename,
            "error":      error,
            "retryCount": retryCount,
        ])
        let status = queue.status()
        notifyListeners("queueStatusChanged", data: [
            "pending":        status.pending,
            "failed":         status.failed,
            "totalProcessed": status.totalProcessed,
        ])
    }
}
