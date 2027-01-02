import Foundation

/// The requests of the upload routes (`photo-uploads.ts` in `contracts`).
enum Requests {
  /// Versions 3 to 6 of the IETF's resumable uploads are the server's; iOS names its own.
  static let path = "/api/photos/uploads"

  static func start(_ file: Kept, at server: String, token: String) -> URLRequest {
    struct Body: Encodable {
      let name: String
      let bytes: Int64
      let sha256: String
      let modifiedAt: Int64
    }

    var request = request("POST", url(server, path), token)
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONEncoder().encode(
      Body(name: file.name, bytes: file.bytes, sha256: file.sha256, modifiedAt: file.modifiedAt))
    return request
  }

  /// A chunk without bytes, which answers how far the upload is and finishes one that is whole.
  static func ask(_ uploadId: String, at server: String, token: String) -> URLRequest {
    var request = request("PATCH", url(server, path, uploadId), token)
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    request.setValue("0", forHTTPHeaderField: "Upload-Offset")
    request.httpBody = Data()
    return request
  }

  /// All that is left of a file, in one request that iOS goes on with by itself. It does so only for
  /// one that names no offset, so the address says where the bytes begin.
  static func send(_ uploadId: String, from offset: Int64, at server: String, token: String) -> URLRequest {
    var request = request("PATCH", url(server, path, uploadId, from: offset), token)
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    // The server hashes a file that is whole before it answers, for minutes if it is a long one.
    request.timeoutInterval = 600
    return request
  }

  static func giveUp(_ uploadId: String, at server: String, token: String) -> URLRequest {
    request("DELETE", url(server, path, uploadId), token)
  }

  /// What tells whether Lar is there (`Reply.isLarsHealth`).
  static func health(at server: String) -> URLRequest {
    URLRequest(url: url(server, "/api/health"), cachePolicy: .reloadIgnoringLocalCacheData)
  }

  private static func url(_ server: String, _ path: String, _ uploadId: String? = nil, from offset: Int64 = 0) -> URL {
    var address = trimmed(server) + path
    if let uploadId {
      address += "/" + (uploadId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
    }
    if offset > 0 { address += "?from=\(offset)" }

    // An address that is none fails as one that nobody answers at.
    return URL(string: address) ?? URL(fileURLWithPath: "/")
  }

  private static func request(_ method: String, _ url: URL, _ token: String) -> URLRequest {
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    request.httpMethod = method
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    return request
  }
}
