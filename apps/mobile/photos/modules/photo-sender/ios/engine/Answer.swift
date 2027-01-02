import Foundation

/// What a request to the server came to, by what it means for its file.
enum Answer: Equatable {
  case done(Outcome)
  /// The server has this many bytes, of this upload if it was just started.
  case at(Int64, uploadId: String?)
  /// The server doesn't know the upload any more, or its bytes were not the file.
  case lost
  /// An earlier request of the upload still runs, or the server is finishing it.
  case busy(wait: TimeInterval?)
  /// Nobody answered, or the server takes nothing from anyone for now.
  case away(wait: TimeInterval?)
  /// The server failed in a way that may pass.
  case hiccup(Trouble, wait: TimeInterval?)
  case unauthorized
  case refused(Trouble)
  /// Something else than Lar answered: a proxy in front of it, or whatever is at its address on the
  /// network the phone is in now. `Trouble` is what it comes to if Lar is there.
  case strange(Trouble)
}

/// An HTTP answer; status 0 when there was none.
struct Reply: Equatable {
  var status = 0
  var body = Data()
  var retryAfter: TimeInterval?

  static let none = Reply()
}

/// What was asked of the server.
enum Asked {
  case start, progress, bytes
}

extension Answer {
  /// The codes of the server's own refusals (`errors.ts` in `contracts`).
  private static let codes: Set<String> = [
    "unauthenticated", "forbidden", "not_found", "invalid_args", "conflict", "expired", "rate_limited", "internal",
  ]

  /// The fields of every body the upload routes answer with (`photo-uploads.ts` in `contracts`).
  private struct Body: Decodable {
    var kind: String?
    var uploadId: String?
    var offset: Int64?
    var had: Bool?
    var restored: Bool?
    var code: String?
    var message: String?
  }

  init(_ reply: Reply, to asked: Asked) {
    let body = (try? JSONDecoder().decode(Body.self, from: reply.body)) ?? Body()
    let isServers = body.code.map(Answer.codes.contains) == true && body.message != nil
    let wait = reply.retryAfter

    func refusal(_ reason: Reason) -> Answer { .refused(Trouble(reason, body.message)) }

    switch reply.status {
    case 200:
      self = Answer.success(body) ?? .strange(Trouble(.server))
    case 401 where isServers:
      self = .unauthorized
    case 403 where isServers:
      self = .refused(Trouble(.forbidden))
    case 409 where isServers && body.offset != nil:
      self = .at(body.offset ?? 0, uploadId: nil)
    case 409 where isServers:
      self = refusal(.refused)
    case 400 where isServers && asked == .start:
      self = .refused(Trouble(.kind))
    case 400 where isServers:
      self = .refused(Trouble(.broken))
    case 404 where isServers && asked != .start, 422 where isServers:
      self = .lost
    case 423 where isServers:
      self = .busy(wait: wait)
    case 507 where isServers && body.code == "rate_limited":
      self = refusal(.room)
    case 0, 408, 429, 502, 503, 504:
      self = .away(wait: wait)
    case 500 where isServers:
      self = .hiccup(Trouble(.server, body.message), wait: wait)
    case _ where isServers:
      self = refusal(.server)
    case 413:
      self = .strange(Trouble(.large))
    case 500:
      self = .strange(Trouble(.server))
    default:
      self = .strange(Trouble(.address))
    }
  }

  private static func success(_ body: Body) -> Answer? {
    let isBack = body.restored == true

    switch body.kind {
    case "have": return .done(isBack ? .restored : .had)
    case "done": return .done(isBack ? .restored : body.had == true ? .had : .uploaded)
    case "send" where body.uploadId != nil, "more": return body.offset.map { .at($0, uploadId: body.uploadId) }
    default: return nil
    }
  }
}

extension Reply {
  /// Whether this is what a Lar server answers to `Requests.health`. Any other server may say that it
  /// is "ok" there too, and only Lar names its release.
  var isLarsHealth: Bool {
    struct Health: Decodable {
      let status: String
      let release: String
    }

    return status == 200 && (try? JSONDecoder().decode(Health.self, from: body))?.status == "ok"
  }
}
