import Foundation

final class ApiClient {
    private let session: URLSession

    init() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 30
        self.session = URLSession(configuration: cfg)
    }

    func pair(serverUrl: String, code: String, deviceName: String) throws -> PairResponse {
        let base = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let url = try makeURL("\(base)/api/device/pair")
        let body: [String: Any] = [
            "code": code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
            "deviceName": deviceName,
            "model": PowerInfo.hardwareModel(),
            "platform": "macos",
            "osVersion": PowerInfo.osVersionString(),
            "appVersion": "1.0.0"
        ]
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, status) = try performSync(req)
        guard (200...299).contains(status) else {
            throw ApiError.http(status, extractError(from: data))
        }
        return try JSONDecoder().decode(PairResponse.self, from: data)
    }

    func sync(config: AgentConfig, payload: SyncRequest) throws -> SyncResponse {
        let url = try makeURL("\(config.serverUrl)/api/device/sync")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(config.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(payload)

        let (data, status) = try performSync(req)
        guard (200...299).contains(status) else {
            throw ApiError.http(status, extractError(from: data))
        }
        return try JSONDecoder().decode(SyncResponse.self, from: data)
    }

    func ackCommand(config: AgentConfig, commandId: Int64, status: String, message: String) {
        guard let url = try? makeURL("\(config.serverUrl)/api/device/commands/\(commandId)/ack") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(config.deviceToken)", forHTTPHeaderField: "Authorization")
        let body: [String: String] = ["status": status, "message": String(message.prefix(200))]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        _ = try? performSync(req)
    }

    func uploadSnapshot(config: AgentConfig, imageBase64: String, activeApp: String?, commandId: Int64?) throws {
        let url = try makeURL("\(config.serverUrl)/api/device/snapshot")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(config.deviceToken)", forHTTPHeaderField: "Authorization")
        var body: [String: Any] = [
            "imageBase64": imageBase64,
            "mimeType": "image/jpeg"
        ]
        if let activeApp { body["activeApp"] = activeApp }
        if let commandId { body["commandId"] = commandId }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, status) = try performSync(req)
        guard (200...299).contains(status) else {
            throw ApiError.http(status, extractError(from: data))
        }
    }

    func verifyReleaseCode(config: AgentConfig, code: String) -> Bool {
        guard let url = try? makeURL("\(config.serverUrl)/api/device/verify-release") else { return false }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(config.deviceToken)", forHTTPHeaderField: "Authorization")
        let body = ["code": code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, status) = try? performSync(req), (200...299).contains(status),
              let decoded = try? JSONDecoder().decode(ReleaseVerifyResponse.self, from: data) else {
            return false
        }
        return decoded.valid
    }

    func makeWebSocketTask(config: AgentConfig) throws -> URLSessionWebSocketTask {
        let wsBase = config.serverUrl
            .replacingOccurrences(of: "https://", with: "wss://")
            .replacingOccurrences(of: "http://", with: "ws://")
        let url = try makeURL("\(wsBase)/ws/device")
        var req = URLRequest(url: url)
        req.setValue("Bearer \(config.deviceToken)", forHTTPHeaderField: "Authorization")
        return session.webSocketTask(with: req)
    }

    private func makeURL(_ str: String) throws -> URL {
        guard let url = URL(string: str) else { throw ApiError.invalidUrl(str) }
        return url
    }

    private func performSync(_ req: URLRequest) throws -> (Data, Int) {
        let sema = DispatchSemaphore(value: 0)
        var outData = Data()
        var outStatus = 0
        var outError: Error?

        let task = session.dataTask(with: req) { data, response, error in
            if let error { outError = error }
            if let data { outData = data }
            if let http = response as? HTTPURLResponse { outStatus = http.statusCode }
            sema.signal()
        }
        task.resume()
        _ = sema.wait(timeout: .now() + 30)
        if let outError { throw outError }
        return (outData, outStatus)
    }

    private func extractError(from data: Data) -> String {
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let msg = obj["error"] as? String {
            return msg
        }
        return "Request failed"
    }
}

enum ApiError: LocalizedError {
    case invalidUrl(String)
    case http(Int, String)

    var errorDescription: String? {
        switch self {
        case .invalidUrl(let s): return "Invalid URL: \(s)"
        case .http(let code, let msg): return "HTTP \(code): \(msg)"
        }
    }
}
