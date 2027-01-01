import Foundation

/// A session's two tokens, as the SDK stores them.
struct Tokens: Codable, Equatable {
  /// Opens the server for some minutes.
  let token: String
  /// Renews both, once.
  let refreshToken: String
}

/// The session this app is signed in with, as the keychain holds it.
struct SessionRecord: Codable, Equatable {
  /// The media server's address.
  let server: String
  let owner: Owner
  /// None once the session was let go of. Whose it was stays, for what waits to be sent.
  var tokens: Tokens?
  /// The server refused to renew it.
  var isRefused = false

  init(server: String, owner: Owner, tokens: Tokens?) {
    self.server = normal(server)
    self.owner = owner
    self.tokens = tokens
  }

  /// The tokens, unless the session is over.
  var valid: Tokens? { isRefused ? nil : tokens }
}

/// The one place the session is kept in.
protocol SessionVault: Sendable {
  /// Fails while it can't be read, as before the phone was first unlocked.
  func read() throws -> SessionRecord?
  func write(_ record: SessionRecord) throws
  func clear() throws
}

/// Sends a request and hears its answer now; `Reply.none` when nobody answered. In a task that was
/// cancelled nothing is sent, and what is on its way ends.
protocol Line: Sendable {
  func send(_ request: URLRequest) async -> Reply
}

/// What a renewal came to, in the words the SDK hears (`StoreRenewal` in `token-storage.ts`).
enum Renewal: Equatable {
  case renewed(Tokens)
  case refused
  /// The server was not reached, or asked to wait.
  case unreached
  case failed(String)
}

/// Who may send now.
enum Pass: Equatable {
  /// A token, and the address it may be sent to.
  case token(String, ends: Date, at: String)
  /// Nobody of that name is signed in.
  case nobody
  /// The session could not be read or renewed for now.
  case away
}

/// Keeps the app's session, and is the only one who renews it, for the app's JavaScript and for the
/// sender alike.
///
/// A refresh token works once. Someone who still uses an old one a while after the next was used ends
/// the session, and two who each keep their own would do so sooner or later. So there is one copy, in
/// the vault, and one renewal at a time. Whoever asks says which tokens they hold: when the vault has
/// newer ones they get those, and nothing is sent.
actor SessionKeeper {
  private let vault: SessionVault
  private let line: Line
  private let now: @Sendable () -> Date
  private let stayAwake: @Sendable () -> @Sendable () -> Void
  private var running: (held: Tokens, task: Task<Renewal, Never>)?
  /// A renewed session the vault would not take, which counts until it does.
  private var unsaved: SessionRecord?
  /// Counts who came and went, so that a renewal knows whether the session is still the one it renews.
  private var turn = 0

  init(
    vault: SessionVault, line: Line,
    now: @escaping @Sendable () -> Date = { Date() },
    stayAwake: @escaping @Sendable () -> @Sendable () -> Void = { {} }
  ) {
    self.vault = vault
    self.line = line
    self.now = now
    self.stayAwake = stayAwake
  }

  /// The session, or the trace of the last one; fails while the vault can't be read.
  func record() throws -> SessionRecord? {
    if let unsaved {
      if (try? vault.write(unsaved)) != nil { self.unsaved = nil }
      return unsaved
    }

    return try vault.read()
  }

  /// Keeps a new sign-in, in place of whatever was there.
  func save(_ tokens: Tokens, server: String, convexUrl: String) throws {
    guard let userId = Claims(tokens.token)?.userId else { throw SessionUnreadable() }

    try vault.write(SessionRecord(server: server, owner: Owner(core: convexUrl, userId: userId), tokens: tokens))
    begins()
  }

  /// The tokens for the app that connects to `server`. None once the server refused them: the app then
  /// opens signed out also where it can't ask.
  func tokens(at server: String) throws -> Tokens? {
    guard let record = try record(), record.server == normal(server) else { return nil }
    return record.valid
  }

  /// Lets go of the session, and remembers whose it was.
  func letGo() throws {
    guard var record = try record() else { return }

    record.tokens = nil
    try vault.write(record)
    begins()
  }

  /// Forgets the session and whose it was.
  func forget() throws {
    try vault.clear()
    begins()
  }

  /// Begins a turn: what was renewed of the last session is over, and no renewal of it is asked for.
  private func begins() {
    unsaved = nil
    turn += 1
    running?.task.cancel()
  }

  /// Renews the session that `held` is of, unless someone did since. One that is not here any more is
  /// over, and is refused.
  func renew(_ held: Tokens) async -> Renewal {
    if let running, running.held == held { return await running.task.value }
    while let running { _ = await running.task.value }

    let record: SessionRecord?
    do { record = try self.record() } catch { return .unreached }
    guard let record, let kept = record.valid, Claims(kept.token)?.subject == Claims(held.token)?.subject
    else { return .refused }
    guard kept == held || !isFresh(kept.token, for: 0) else { return .renewed(kept) }

    let task = Task { [turn] in await self.ask(record, kept, in: turn) }
    running = (kept, task)

    return await task.value
  }

  /// A token of `owner`'s that is good for `seconds` more.
  func pass(for owner: Owner, goodFor seconds: TimeInterval) async -> Pass {
    guard let record = try? record() else { return noRecord() }
    guard record.owner == owner, let tokens = record.valid else { return .nobody }
    guard !isFresh(tokens.token, for: seconds) else { return pass(tokens, record) }

    return pass(after: await renew(tokens), or: tokens, record)
  }

  /// Another token of `owner`'s than `token`, which the server refused.
  func pass(for owner: Owner, refused token: String) async -> Pass {
    guard let record = try? record() else { return noRecord() }
    guard record.owner == owner, let tokens = record.valid else { return .nobody }
    guard tokens.token == token else { return pass(tokens, record) }

    return pass(after: await renew(tokens), or: nil, record)
  }

  private func noRecord() -> Pass {
    do { return try record() == nil ? .nobody : .away } catch { return .away }
  }

  private func pass(_ tokens: Tokens, _ record: SessionRecord) -> Pass {
    .token(tokens.token, ends: Claims(tokens.token)?.ends ?? .distantFuture, at: record.server)
  }

  private func pass(after renewal: Renewal, or older: Tokens?, _ record: SessionRecord) -> Pass {
    switch renewal {
    case .renewed(let tokens):
      // Someone else may have signed in while the server answered.
      return Claims(tokens.token)?.userId == record.owner.userId ? pass(tokens, record) : .nobody
    case .refused:
      return .nobody
    case .unreached, .failed:
      // One that has some time left still serves.
      guard let older, isFresh(older.token, for: 0) else { return .away }
      return pass(older, record)
    }
  }

  /// Whether a token has `seconds` left, or half its life where that is shorter.
  private func isFresh(_ token: String, for seconds: TimeInterval) -> Bool {
    guard let claims = Claims(token), let ends = claims.ends else { return true }
    let half = claims.issued.map { ends.timeIntervalSince($0) / 2 } ?? seconds

    return ends > now() + min(seconds, half)
  }

  /// Asks the server for new tokens and writes them down, before iOS may put the app to sleep.
  private func ask(_ record: SessionRecord, _ asked: Tokens, in turn: Int) async -> Renewal {
    let sleep = stayAwake()
    defer {
      running = nil
      sleep()
    }

    guard let request = Renewal.request(asked, at: record.owner.core) else { return .refused }
    let renewal = Renewal(await line.send(request))

    // Meanwhile the person may have signed out, or someone else in.
    guard turn == self.turn else { return .refused }
    var kept = record

    switch renewal {
    case .renewed(let tokens):
      kept.tokens = tokens
    case .refused:
      kept.isRefused = true
    case .unreached, .failed:
      return renewal
    }

    unsaved = (try? vault.write(kept)) == nil ? kept : nil

    return renewal
  }
}

/// A token that doesn't say whose it is.
struct SessionUnreadable: Error {}

/// What a token says of itself.
struct Claims {
  /// The person and the session, as `userId|sessionId`.
  let subject: String
  let ends: Date?
  let issued: Date?

  var userId: String { String(subject.prefix { $0 != "|" }) }
  /// The same for all tokens of the session.
  var sessionId: String { String(subject.dropFirst(userId.count + 1)) }

  init?(_ token: String) {
    let parts = token.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3 else { return nil }

    var text = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    text += String(repeating: "=", count: (4 - text.count % 4) % 4)

    struct Body: Decodable {
      let sub: String
      let exp: Double?
      let iat: Double?
    }

    guard let data = Data(base64Encoded: text), let body = try? JSONDecoder().decode(Body.self, from: data),
      !body.sub.isEmpty
    else { return nil }

    subject = body.sub
    ends = body.exp.map(Date.init(timeIntervalSince1970:))
    issued = body.iat.map(Date.init(timeIntervalSince1970:))
  }
}

extension Renewal {
  /// The core's own call, as the SDK's engine makes it (`auth.ts`).
  static func request(_ held: Tokens, at convexUrl: String) -> URLRequest? {
    struct Call: Encodable {
      struct Arguments: Encodable { let refreshToken: String }
      let path = "auth:signIn"
      let format = "convex_encoded_json"
      let args: [Arguments]
    }

    guard let url = URL(string: trimmed(convexUrl) + "/api/action") else { return nil }

    var request = URLRequest(url: url, timeoutInterval: 30)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONEncoder().encode(Call(args: [.init(refreshToken: held.refreshToken)]))

    return request
  }

  init(_ reply: Reply) {
    struct Body: Decodable {
      struct Value: Decodable {
        let isRefusal: Bool
        let tokens: Tokens?

        enum Keys: CodingKey { case tokens }

        init(from decoder: Decoder) throws {
          let fields = try decoder.container(keyedBy: Keys.self)
          // Only an answer that says "no tokens" refuses. Any other is a fault of the server.
          isRefusal = fields.contains(.tokens) ? try fields.decodeNil(forKey: .tokens) : false
          tokens = try fields.decodeIfPresent(Tokens.self, forKey: .tokens)
        }
      }

      struct Failure: Decodable { let code: String? }

      let status: String
      let value: Value?
      let errorData: Failure?
    }

    /// Convex's status for a function that failed.
    let functionFailed = 560

    guard reply.status == 200 || reply.status == functionFailed else {
      self = .unreached
      return
    }

    let body = try? JSONDecoder().decode(Body.self, from: reply.body)

    if let tokens = body?.value?.tokens {
      self = .renewed(tokens)
    } else if body?.status == "success", body?.value?.isRefusal == true {
      self = .refused
    } else {
      switch body?.errorData?.code {
      case "unauthenticated", "forbidden", "expired": self = .refused
      case "rate_limited": self = .unreached
      default: self = .failed("The server could not renew the session")
      }
    }
  }
}

/// An address in the one form that `normalizeServerUrl` gives it in the app's JavaScript, so that the
/// two never take one address for two.
func normal(_ address: String) -> String {
  guard var parts = URLComponents(string: address), let scheme = parts.scheme, let host = parts.host else {
    return trimmed(address)
  }
  parts.scheme = scheme.lowercased()
  parts.host = host.lowercased()
  if parts.port == ["http": 80, "https": 443][scheme.lowercased()] { parts.port = nil }

  return trimmed(parts.string ?? address)
}

/// An address without the slashes at its end, to put a path after it.
func trimmed(_ address: String) -> String {
  var address = address
  while address.hasSuffix("/") { address.removeLast() }
  return address
}
