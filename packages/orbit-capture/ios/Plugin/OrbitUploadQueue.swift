// ============================================================
// OrbitUploadQueue — iOS Upload Queue
// ============================================================
// Singleton that manages the persistent upload queue.
//
// Persistence: UserDefaults (queue JSON + config JSON).
// Upload: URLSession with multipart/form-data.
// Retry: exponential backoff, capped at retryMaxMs.
// Photo export: PHImageManager → JPEG data (preserves metadata).

import Foundation
import Photos
import UIKit

// MARK: - Models

struct OrbitCaptureConfig {
    var serverUrl:    String  = ""
    var uploadToken:  String? = nil
    var defaultTags:  [String] = []
    var defaultSource: String  = "photo_library"
    var maxQueueSize: Int    = 200
    var retryBaseMs:  Int    = 5_000
    var retryMaxMs:   Int    = 300_000
    var maxRetries:   Int    = 10
}

struct OrbitQueueItem: Codable {
    var id:          String
    var localId:     String   // PHAsset localIdentifier
    var filename:    String
    var capturedAt:  String
    var addedAt:     String
    var tags:        [String]
    var notes:       String
    var source:      String
    var retryCount:  Int
    var status:      String   // "pending" | "failed"
    var lastError:   String?
}

struct QueueStatusResult {
    let pending:        Int
    let failed:         Int
    let totalProcessed: Int
}

// MARK: - Delegate

protocol OrbitUploadQueueDelegate: AnyObject {
    func uploadDidSucceed(result: [String: Any])
    func uploadDidFail(filename: String, error: String, retryCount: Int)
}

// MARK: - Queue

final class OrbitUploadQueue {

    static let shared = OrbitUploadQueue()

    weak var delegate: OrbitUploadQueueDelegate?

    private(set) var currentFetchResult: PHFetchResult<PHAsset>?

    private var config = OrbitCaptureConfig()
    private let ud     = UserDefaults.standard
    private let queueKey  = "OrbitCaptureQueue_v1"
    private let configKey = "OrbitCaptureConfig_v1"

    private var activeItemIds = Set<String>()
    private var totalProcessed = 0
    private let lock = NSLock()

    private init() {
        loadConfig()
    }

    // ---- Configuration ----------------------------------------------------

    func configure(_ cfg: OrbitCaptureConfig) {
        lock.lock()
        config = cfg
        lock.unlock()
        saveConfig()
        processQueue()
    }

    // ---- Snapshot ---------------------------------------------------------

    func snapshotCurrentAssets() {
        let opts = PHFetchOptions()
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        opts.fetchLimit = 1
        currentFetchResult = PHAsset.fetchAssets(with: .image, options: nil)
    }

    func updateFetchResult(_ result: PHFetchResult<PHAsset>) {
        currentFetchResult = result
    }

    // ---- Enqueue ----------------------------------------------------------

    func enqueue(asset: PHAsset) {
        let capturedAt: String
        if let date = asset.creationDate {
            capturedAt = ISO8601DateFormatter().string(from: date)
        } else {
            capturedAt = ISO8601DateFormatter().string(from: Date())
        }

        lock.lock()
        var queue = loadQueue()
        let cfg = config

        // Deduplicate by PHAsset localIdentifier
        if queue.contains(where: { $0.localId == asset.localIdentifier }) {
            lock.unlock()
            return
        }

        let item = OrbitQueueItem(
            id:         UUID().uuidString,
            localId:    asset.localIdentifier,
            filename:   buildFilename(asset: asset),
            capturedAt: capturedAt,
            addedAt:    ISO8601DateFormatter().string(from: Date()),
            tags:       cfg.defaultTags,
            notes:      "",
            source:     cfg.defaultSource,
            retryCount: 0,
            status:     "pending",
            lastError:  nil
        )

        queue.append(item)

        // Enforce max queue size — drop oldest pending items
        while queue.count > cfg.maxQueueSize {
            if let idx = queue.firstIndex(where: { $0.status == "pending" }) {
                queue.remove(at: idx)
            } else {
                break
            }
        }

        saveQueue(queue)
        lock.unlock()

        scheduleItem(id: item.id, delay: 0)
    }

    // ---- Queue control ----------------------------------------------------

    func flush() {
        lock.lock()
        var queue = loadQueue()
        for i in queue.indices where queue[i].status == "failed" {
            queue[i].status     = "pending"
            queue[i].retryCount = 0
            queue[i].lastError  = nil
        }
        saveQueue(queue)
        lock.unlock()
        processQueue()
    }

    func clearFailed() {
        lock.lock()
        var queue = loadQueue()
        queue.removeAll { $0.status == "failed" }
        saveQueue(queue)
        lock.unlock()
    }

    func status() -> QueueStatusResult {
        lock.lock()
        let queue = loadQueue()
        let tp    = totalProcessed
        lock.unlock()
        return QueueStatusResult(
            pending:        queue.filter { $0.status == "pending" }.count,
            failed:         queue.filter { $0.status == "failed" }.count,
            totalProcessed: tp
        )
    }

    // ---- Private: scheduling ----------------------------------------------

    private func processQueue() {
        lock.lock()
        let queue = loadQueue()
        let active = activeItemIds
        lock.unlock()

        for item in queue where item.status == "pending" && !active.contains(item.id) {
            scheduleItem(id: item.id, delay: 0)
        }
    }

    private func scheduleItem(id: String, delay: TimeInterval) {
        lock.lock()
        guard !activeItemIds.contains(id) else { lock.unlock(); return }
        activeItemIds.insert(id)
        lock.unlock()

        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay) { [weak self] in
            self?.uploadItem(id: id)
        }
    }

    // ---- Private: upload --------------------------------------------------

    private func uploadItem(id: String) {
        lock.lock()
        var queue = loadQueue()
        guard let idx = queue.firstIndex(where: { $0.id == id }) else {
            activeItemIds.remove(id)
            lock.unlock()
            return
        }
        let item = queue[idx]
        let cfg  = config
        lock.unlock()

        guard !cfg.serverUrl.isEmpty else {
            // No server configured — back off and retry
            lock.lock()
            activeItemIds.remove(id)
            lock.unlock()
            scheduleItem(id: id, delay: TimeInterval(cfg.retryBaseMs) / 1000)
            return
        }

        // Export the photo as JPEG
        exportImage(localId: item.localId) { [weak self] data, filename in
            guard let self = self else { return }
            guard let imageData = data else {
                self.handleFailure(id: id, filename: item.filename, error: "Could not export image")
                return
            }

            let finalFilename = filename ?? item.filename
            self.performUpload(item: item, imageData: imageData, filename: finalFilename, cfg: cfg) { result in
                switch result {
                case .success(let responseDict):
                    self.lock.lock()
                    var q = self.loadQueue()
                    q.removeAll { $0.id == id }
                    self.saveQueue(q)
                    self.totalProcessed += 1
                    self.activeItemIds.remove(id)
                    self.lock.unlock()
                    self.delegate?.uploadDidSucceed(result: responseDict)

                case .failure(let error):
                    self.handleFailure(id: id, filename: item.filename, error: error.localizedDescription)
                }
            }
        }
    }

    private func handleFailure(id: String, filename: String, error: String) {
        lock.lock()
        var queue = loadQueue()
        guard let idx = queue.firstIndex(where: { $0.id == id }) else {
            activeItemIds.remove(id)
            lock.unlock()
            return
        }
        queue[idx].retryCount += 1
        queue[idx].lastError   = error
        let retryCount = queue[idx].retryCount
        let cfg        = config

        if retryCount >= cfg.maxRetries {
            queue[idx].status = "failed"
            saveQueue(queue)
            activeItemIds.remove(id)
            lock.unlock()
            delegate?.uploadDidFail(filename: filename, error: error, retryCount: retryCount)
        } else {
            saveQueue(queue)
            activeItemIds.remove(id)
            lock.unlock()
            delegate?.uploadDidFail(filename: filename, error: error, retryCount: retryCount)
            let delay = backoffSeconds(retry: retryCount - 1, base: cfg.retryBaseMs, max: cfg.retryMaxMs)
            scheduleItem(id: id, delay: delay)
        }
    }

    private func performUpload(
        item: OrbitQueueItem,
        imageData: Data,
        filename: String,
        cfg: OrbitCaptureConfig,
        completion: @escaping (Result<[String: Any], Error>) -> Void
    ) {
        let urlString = cfg.serverUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                        + "/api/captures/upload"
        guard let url = URL(string: urlString) else {
            completion(.failure(NSError(domain: "OrbitCapture", code: 0,
                                        userInfo: [NSLocalizedDescriptionKey: "Invalid server URL"])))
            return
        }

        let boundary = "OrbitCaptureBoundary_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        var request  = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        if let token = cfg.uploadToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        var body = Data()
        func append(_ string: String) { body.append(Data(string.utf8)) }

        // file field
        append("--\(boundary)\r\n")
        append("Content-Disposition: form-data; name=\"file\"; filename=\"\(filename)\"\r\n")
        append("Content-Type: image/jpeg\r\n\r\n")
        body.append(imageData)
        append("\r\n")

        // tags field
        if !item.tags.isEmpty {
            append("--\(boundary)\r\n")
            append("Content-Disposition: form-data; name=\"tags\"\r\n\r\n")
            append(item.tags.joined(separator: ","))
            append("\r\n")
        }

        // source field
        append("--\(boundary)\r\n")
        append("Content-Disposition: form-data; name=\"source\"\r\n\r\n")
        append(item.source)
        append("\r\n")

        // capturedAt field
        append("--\(boundary)\r\n")
        append("Content-Disposition: form-data; name=\"capturedAt\"\r\n\r\n")
        append(item.capturedAt)
        append("\r\n")

        // notes field
        if !item.notes.isEmpty {
            append("--\(boundary)\r\n")
            append("Content-Disposition: form-data; name=\"notes\"\r\n\r\n")
            append(item.notes)
            append("\r\n")
        }

        append("--\(boundary)--\r\n")
        request.httpBody = body

        URLSession.shared.dataTask(with: request) { data, response, error in
            if let error = error {
                completion(.failure(error))
                return
            }
            guard let httpResponse = response as? HTTPURLResponse else {
                completion(.failure(NSError(domain: "OrbitCapture", code: 0,
                                            userInfo: [NSLocalizedDescriptionKey: "No HTTP response"])))
                return
            }
            guard (200...299).contains(httpResponse.statusCode) else {
                let body = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                completion(.failure(NSError(domain: "OrbitCapture", code: httpResponse.statusCode,
                                            userInfo: [NSLocalizedDescriptionKey: "HTTP \(httpResponse.statusCode): \(body)"])))
                return
            }
            guard let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                completion(.failure(NSError(domain: "OrbitCapture", code: 0,
                                            userInfo: [NSLocalizedDescriptionKey: "Invalid JSON response"])))
                return
            }
            completion(.success(json))
        }.resume()
    }

    // ---- Private: photo export --------------------------------------------

    private func exportImage(localId: String, completion: @escaping (Data?, String?) -> Void) {
        let assets = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: nil)
        guard let asset = assets.firstObject else {
            completion(nil, nil)
            return
        }

        let opts = PHImageRequestOptions()
        opts.isSynchronous      = false
        opts.deliveryMode       = .highQualityFormat
        opts.isNetworkAccessAllowed = true
        opts.resizeMode         = .none

        PHImageManager.default().requestImageDataAndOrientation(for: asset, options: opts) { data, uti, _, info in
            guard let rawData = data else {
                completion(nil, nil)
                return
            }

            // Determine filename from PHAsset resource
            let resources = PHAssetResource.assetResources(for: asset)
            let originalFilename = resources.first?.originalFilename

            // Convert to JPEG if needed (handles HEIC/HEIF)
            if let uti = uti, (uti == "public.heic" || uti == "public.heif") {
                if let image = UIImage(data: rawData),
                   let jpegData = image.jpegData(compressionQuality: 0.92) {
                    let jpegFilename = (originalFilename as NSString?)?.deletingPathExtension
                                        .appending(".jpg") ?? "capture.jpg"
                    completion(jpegData, jpegFilename)
                } else {
                    completion(nil, nil)
                }
            } else {
                completion(rawData, originalFilename ?? "capture.jpg")
            }
        }
    }

    // ---- Private: helpers -------------------------------------------------

    private func buildFilename(asset: PHAsset) -> String {
        let resources = PHAssetResource.assetResources(for: asset)
        return resources.first?.originalFilename ?? "IMG_\(Int(Date().timeIntervalSince1970)).jpg"
    }

    private func backoffSeconds(retry: Int, base: Int, max: Int) -> TimeInterval {
        let ms = min(Double(base) * pow(2.0, Double(retry)), Double(max))
        return ms / 1000.0
    }

    // ---- Persistence ------------------------------------------------------

    private func loadQueue() -> [OrbitQueueItem] {
        guard let data = ud.data(forKey: queueKey),
              let items = try? JSONDecoder().decode([OrbitQueueItem].self, from: data) else {
            return []
        }
        return items
    }

    private func saveQueue(_ queue: [OrbitQueueItem]) {
        if let data = try? JSONEncoder().encode(queue) {
            ud.set(data, forKey: queueKey)
        }
    }

    private func loadConfig() {
        guard let data = ud.data(forKey: configKey),
              let saved = try? JSONDecoder().decode(SavedConfig.self, from: data) else {
            return
        }
        config.serverUrl    = saved.serverUrl
        config.uploadToken  = saved.uploadToken
        config.defaultTags  = saved.defaultTags
        config.defaultSource = saved.defaultSource
        config.maxQueueSize = saved.maxQueueSize
        config.retryBaseMs  = saved.retryBaseMs
        config.retryMaxMs   = saved.retryMaxMs
        config.maxRetries   = saved.maxRetries
    }

    private func saveConfig() {
        let saved = SavedConfig(config: config)
        if let data = try? JSONEncoder().encode(saved) {
            ud.set(data, forKey: configKey)
        }
    }

    private struct SavedConfig: Codable {
        var serverUrl:    String
        var uploadToken:  String?
        var defaultTags:  [String]
        var defaultSource: String
        var maxQueueSize: Int
        var retryBaseMs:  Int
        var retryMaxMs:   Int
        var maxRetries:   Int

        init(config: OrbitCaptureConfig) {
            serverUrl    = config.serverUrl
            uploadToken  = config.uploadToken
            defaultTags  = config.defaultTags
            defaultSource = config.defaultSource
            maxQueueSize = config.maxQueueSize
            retryBaseMs  = config.retryBaseMs
            retryMaxMs   = config.retryMaxMs
            maxRetries   = config.maxRetries
        }
    }
}
