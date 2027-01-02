import CryptoKit
import Foundation

func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

/// A clock that stands still until it is moved.
final class TestClock: Clock, @unchecked Sendable {
  private let lock = NSLock()
  private var time = Date(timeIntervalSince1970: 1_800_000_000)
  private var sleepers: [(until: Date, wake: CheckedContinuation<Void, Never>)] = []
  /// How much time goes by each time that somebody looks.
  var tick: TimeInterval = 0

  var now: Date {
    lock.withLock {
      defer { time += tick }
      return time
    }
  }

  func sleep(until: Date) async {
    await withCheckedContinuation { wake in
      let isPast = lock.withLock {
        if until > time { sleepers.append((until, wake)) }
        return until <= time
      }
      if isPast { wake.resume() }
    }
  }

  func move(by seconds: TimeInterval) {
    let due = lock.withLock {
      time += seconds
      let due = sleepers.filter { $0.until <= time }
      sleepers.removeAll { $0.until <= time }
      return due
    }
    for each in due { each.wake.resume() }
  }
}

/// A Lar server as its upload routes and its renewals answer, with one vault a person. It is stricter
/// than the real one: a refresh token that one launch of the app uses twice ends its session at once.
/// As on the real one, the token before the newest still serves who never heard of the newest.
final class TestServer: @unchecked Sendable {
  struct Upload {
    let id: String
    let owner: String
    let sha: String
    let size: Int
    var data = Data()
  }

  let address: String
  let core: String
  let clock: TestClock
  /// What the names of its sessions and tokens end with, so that no other server has the same.
  private let host: String
  private let lock = NSRecursiveLock()
  private var serial = 0

  var uploads: [String: Upload] = [:]
  /// What each person has, by the hash, and whether it is in the trash.
  var vaults: [String: [String: Bool]] = [:]
  /// The refresh token that works, by the session.
  var refresh: [String: String] = [:]
  /// What the newest one renewed, and the launch that did, by the session.
  private var renewed: [String: (token: String, by: ObjectIdentifier?)] = [:]
  /// The sessions that were ended here, and whose each refresh token ever was.
  private var ended: Set<String> = []
  private var issued: [String: String] = [:]
  var tokenLife: TimeInterval = 600
  var isDown = false
  var isFull = false
  /// What answers at the address instead, as on another network.
  var stranger: Reply?
  /// What the app itself sent to that, beside iOS's tasks.
  var strangers: [URLRequest] = []
  /// What the app itself sent and called off before it heard an answer.
  var calledOff: [URLRequest] = []
  /// What a proxy in front of the server answers itself.
  var proxy: @Sendable (URLRequest) -> Reply? = { _ in nil }
  /// The status and body that the next requests of an upload get.
  var refusals: [(Int, String)] = []
  var reused = 0
  var log: [String] = []
  /// Who sent each file's bytes, by the hash.
  var senders: [String: Set<String>] = [:]

  /// Other servers, by their hosts.
  var elsewhere: [String: TestServer] = [:]
  /// Hears of each request that the app itself sends, before it is answered.
  var starts: (URLRequest) -> Void = { _ in }

  init(_ clock: TestClock, at address: String = "http://lar.test") {
    self.clock = clock
    self.address = address
    core = address + "/convex"
    host = URL(string: address)!.host!
  }

  /// Runs `act` while no request is answered.
  func alone(_ act: () -> Void) { lock.withLock(act) }

  func signIn(_ user: String, session: String? = nil) -> Tokens {
    lock.withLock {
      serial += 1
      return issue("\(user)|\(session ?? "s\(serial)@\(host)")")
    }
  }

  func endSession(of tokens: Tokens) {
    lock.withLock {
      let subject = Claims(tokens.token)!.subject
      refresh[subject] = nil
      ended.insert(subject)
    }
  }

  private func issue(_ subject: String) -> Tokens {
    serial += 1
    let now = clock.now.timeIntervalSince1970
    let body = try! JSONSerialization.data(withJSONObject: ["sub": subject, "iat": now, "exp": now + tokenLife, "n": serial])
    let tokens = Tokens(token: "h.\(body.base64EncodedString()).s", refreshToken: "r\(serial)@\(host)")
    refresh[subject] = tokens.refreshToken
    issued[tokens.refreshToken] = subject
    return tokens
  }

  /// Answers a request, whose body is `file`'s where iOS sends one, or that `life` sends itself.
  func answer(_ request: URLRequest, file: Data? = nil, to life: Life? = nil, unless isCancelled: Flag? = nil) -> Reply {
    lock.withLock {
      guard life?.isOver != true, isCancelled?.isSet != true else { return .none }
      if life != nil { starts(request) }
      if let other = elsewhere[request.url?.host ?? ""] { return other.answer(request, file: file, to: life) }
      guard !isDown else { return .none }
      if let reply = stranger ?? proxy(request) {
        if stranger != nil, life != nil { strangers.append(request) }
        return reply
      }

      let path = request.url!.path
      log.append("\(request.httpMethod ?? "") \(path)\(request.url!.query.map { "?\($0)" } ?? "")")

      if path == "/api/health" { return json(200, ["status": "ok", "release": "1.2.3", "activeStreams": 0]) }
      if path == "/convex/api/action" { return renew(request, by: life.map { ObjectIdentifier($0) }) }

      let token = (request.value(forHTTPHeaderField: "Authorization") ?? "").dropFirst("Bearer ".count)
      guard let claims = Claims(String(token)), claims.ends! > clock.now, refresh[claims.subject] != nil
      else { return refuse(401, "unauthenticated") }
      if !refusals.isEmpty {
        let (status, body) = refusals.removeFirst()
        return Reply(status: status, body: Data(body.utf8))
      }

      if path == Requests.path { return start(request, claims.userId) }

      let id = String(path.dropFirst(Requests.path.count + 1))
      guard let upload = uploads[id], upload.owner == claims.userId else { return refuse(404, "not_found") }

      if request.httpMethod == "DELETE" {
        uploads[id] = nil
        return json(200, ["kind": "cancelled"])
      }

      return take(upload, request, file ?? Data())
    }
  }

  private func start(_ request: URLRequest, _ user: String) -> Reply {
    let file = try! JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
    let hash = file["sha256"] as! String

    if let isTrashed = vaults[user]?[hash] {
      vaults[user]?[hash] = false
      return json(200, ["kind": "have", "photoId": "p", "restored": isTrashed])
    }
    if isFull { return refuse(507, "rate_limited") }

    let open = uploads.values.first { $0.owner == user && $0.sha == hash }
    serial += 1
    let upload = open ?? Upload(id: "u\(serial)@\(host)", owner: user, sha: hash, size: file["bytes"] as! Int)
    uploads[upload.id] = upload
    return json(200, ["kind": "send", "uploadId": upload.id, "offset": upload.data.count, "chunkBytes": 8])
  }

  private func take(_ upload: Upload, _ request: URLRequest, _ bytes: Data) -> Reply {
    var upload = upload

    if !bytes.isEmpty {
      let from = Int(request.url!.query?.replacingOccurrences(of: "from=", with: "") ?? "0")!
      guard from == upload.data.count else {
        return json(409, ["code": "conflict", "message": "Moved", "offset": upload.data.count])
      }
      upload.data.append(bytes)
      uploads[upload.id] = upload
      senders[upload.sha, default: []].insert(upload.owner)
    }

    guard upload.data.count >= upload.size else { return json(200, ["kind": "more", "offset": upload.data.count]) }

    uploads[upload.id] = nil
    guard sha(upload.data) == upload.sha else { return refuse(422, "invalid_args") }

    let had = vaults[upload.owner]?[upload.sha] != nil
    vaults[upload.owner, default: [:]][upload.sha] = false
    return json(200, ["kind": "done", "photoId": "p", "had": had, "restored": false])
  }

  private func renew(_ request: URLRequest, by life: ObjectIdentifier?) -> Reply {
    let call = try! JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
    let token = (call["args"] as! [[String: String]])[0]["refreshToken"]!

    if issued[token].map(ended.contains) == true { return json(200, ["status": "success", "value": ["tokens": NSNull()]]) }
    let unheard = renewed.first { $0.value.token == token && $0.value.by != life }?.key

    guard let subject = refresh.first(where: { $0.value == token })?.key ?? unheard, refresh[subject] != nil else {
      reused += 1
      refresh = refresh.filter { _ in false }
      return json(200, ["status": "success", "value": ["tokens": NSNull()]])
    }

    let tokens = issue(subject)
    renewed[subject] = (token, life)
    return json(
      200, ["status": "success", "value": ["tokens": ["token": tokens.token, "refreshToken": tokens.refreshToken]]])
  }

  func refuse(_ status: Int, _ code: String) -> Reply { json(status, ["code": code, "message": "Said so"]) }

  private func json(_ status: Int, _ body: [String: Any]) -> Reply {
    Reply(status: status, body: try! JSONSerialization.data(withJSONObject: body))
  }
}

/// The life of one launch of the app. Once it ended, nothing the launch still does reaches anything.
final class Life: @unchecked Sendable {
  private let lock = NSLock()
  private var ended = false
  /// Whether the disk was copied as it was at the end.
  private var isCopied = false
  private var steps = 0
  private var endsAt: Int?
  private let onEnd: () -> Void
  /// Whether it ended right before it asked iOS to wake it, which is the one moment nothing would.
  private(set) var endedAtKnock = false

  /// - Parameter endsAt: The step at which the app is killed.
  init(endsAt: Int? = nil, onEnd: @escaping () -> Void = {}) {
    self.endsAt = endsAt
    self.onEnd = onEnd
  }

  var isOver: Bool { lock.withLock { ended && isCopied } }
  /// Whether the kill has begun. What the app still writes may not be on the disk that stays.
  var isEnding: Bool { lock.withLock { ended } }
  var taken: Int { lock.withLock { steps } }

  /// A step that the app takes out of itself; whether it still lives.
  @discardableResult func step(isKnock: Bool = false) -> Bool {
    let (isNow, isAlive) = lock.withLock { () -> (Bool, Bool) in
      guard !ended else { return (false, false) }
      steps += 1
      ended = steps == endsAt
      endedAtKnock = ended && isKnock
      return (ended, !ended)
    }
    if isNow {
      onEnd()
      lock.withLock { isCopied = true }
    }
    return isAlive
  }

  func end() {
    lock.withLock {
      ended = true
      isCopied = true
    }
  }

  /// Has the app killed `steps` from now, or not at all.
  func ends(after steps: Int?) { lock.withLock { endsAt = steps.map { self.steps + $0 } } }

  /// Waits for ever, as what runs in an app that was killed does.
  func hang() async { await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in } }
}

/// The keychain, which is the phone's and outlives the app.
final class TestVault: SessionVault, @unchecked Sendable {
  private let lock = NSLock()
  private var kept: SessionRecord?
  var isLocked = false
  var refusesWrites = false
  /// Runs after it was read, and before whoever reads it hears what it has.
  var afterRead: () -> Void = {}

  struct Locked: Error {}

  func read() throws -> SessionRecord? {
    let read = try lock.withLock {
      if isLocked { throw Locked() }
      return kept
    }
    afterRead()
    return read
  }

  func write(_ record: SessionRecord) throws { try change(to: record) }
  func clear() throws { try change(to: nil) }

  /// Keeps `record`, unless the launch that says so is over by then.
  func change(to record: SessionRecord?, by life: Life? = nil) throws {
    try lock.withLock {
      guard life?.isOver != true else { return }
      if isLocked || (refusesWrites && record != nil) { throw Locked() }
      kept = record
    }
  }
}

/// The keychain as one launch of the app has it.
struct LaunchVault: SessionVault {
  let vault: TestVault
  let life: Life

  func read() throws -> SessionRecord? { try vault.read() }
  func clear() throws { try vault.change(to: nil, by: life) }

  func write(_ record: SessionRecord) throws {
    guard life.step() else { return }
    try vault.change(to: record, by: life)
    life.step()
  }
}

struct TestLine: Line {
  let server: TestServer
  let life: Life
  /// Runs while a request is on its way.
  var during: @Sendable (URLRequest) async -> Void = { _ in }

  func send(_ request: URLRequest) async -> Reply {
    guard life.step() else { await life.hang(); return .none }
    let isCancelled = Flag()
    let reply = await withTaskCancellationHandler {
      let reply = server.answer(request, to: life, unless: isCancelled)
      await during(request)
      return reply
    } onCancel: {
      server.alone {
        isCancelled.set()
        server.calledOff.append(request)
      }
    }
    guard life.step() else { await life.hang(); return .none }
    return isCancelled.isSet ? .none : reply
  }
}

/// iOS's own side of a background session: it has the tasks also when the app is gone.
final class TestSystem: @unchecked Sendable {
  struct Job {
    let request: URLRequest
    let file: Data
    let notBefore: Date
  }

  private let lock = NSLock()
  private var jobs: [TaskName: Job] = [:]
  /// Those that are over, in their order, of which something may still be heard.
  private(set) var past: [(TaskName, Job)] = []
  /// Hears of each task that iOS is given.
  var starts: (URLRequest) -> Void = { _ in }

  var names: [TaskName] { lock.withLock { jobs.keys.sorted { $0.description < $1.description } } }

  func add(_ name: TaskName, _ job: Job) {
    starts(job.request)
    lock.withLock { jobs[name] = job }
  }

  func take(_ name: TaskName) -> Job? {
    lock.withLock {
      guard let job = jobs.removeValue(forKey: name) else { return nil }
      past.append((name, job))
      return job
    }
  }

  func job(_ name: TaskName) -> Job? { lock.withLock { jobs[name] } }

  func cancel(_ isGone: (TaskName) -> Bool) {
    lock.withLock {
      for name in jobs.keys where isGone(name) {
        past.append((name, jobs.removeValue(forKey: name)!))
      }
    }
  }
}

struct TestTasks: Tasks {
  let system: TestSystem
  let life: Life

  func live() async -> Set<TaskName> {
    guard life.step() else { await life.hang(); return [] }
    return Set(system.names)
  }

  func upload(_ request: URLRequest, file: URL, bytes: Int64, as name: TaskName) {
    guard life.step() else { return }
    let data = (try? Data(contentsOf: file)) ?? Data()
    expect(Int64(data.count) == bytes, "the file of \(name) has \(data.count) of \(bytes) bytes")
    system.add(name, .init(request: request, file: data, notBefore: .distantPast))
    life.step()
  }

  func knock(_ request: URLRequest, notBefore: Date, as name: TaskName) {
    guard life.step(isKnock: true) else { return }
    system.add(name, .init(request: request, file: Data(), notBefore: notBefore))
    life.step()
  }

  func cancel(_ isGone: @escaping @Sendable (TaskName) -> Bool) async {
    guard life.step() else { return await life.hang() }
    system.cancel(isGone)
  }
}

/// Something a person picked: files by their names.
struct TestPick: Pick {
  var name: String { files[0].0 }
  let files: [(String, Data)]
  var life = Life()
  var fails = false

  init(_ files: (String, Data)..., life: Life = Life(), fails: Bool = false) {
    self.init(files, life: life, fails: fails)
  }

  init(_ files: [(String, Data)], life: Life, fails: Bool) {
    self.files = files
    self.life = life
    self.fails = fails
  }

  func read(into folder: URL) async throws {
    for (name, data) in files {
      guard life.step() else { return await life.hang() }
      try data.prefix(data.count / 2).write(to: folder.appendingPathComponent(name))
      guard life.step() else { return await life.hang() }
      if fails { throw CocoaError(.fileReadUnknown) }
      try data.write(to: folder.appendingPathComponent(name))
    }
    life.step()
  }
}

/// A photo that the phone hands over only when it may, as one in iCloud.
struct SlowPick: Pick {
  let name: String
  let mayEnd: Flag

  func read(into folder: URL) async throws {
    while !mayEnd.isSet { try await Task.sleep(nanoseconds: 100_000) }
    try Data(name.utf8).write(to: folder.appendingPathComponent(name))
  }
}
