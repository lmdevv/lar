import Foundation

/// A phone with the app on it, which can be killed and launched again. What is on its disk, in its
/// keychain, and with iOS stays.
final class Phone: @unchecked Sendable {
  let clock = TestClock()
  let server: TestServer
  let vault = TestVault()
  let system = TestSystem()
  var limits = Limits()
  private(set) var life = Life()
  private(set) var station: Station!
  private(set) var sender: Sender!
  private(set) var keeper: SessionKeeper!
  private(set) var disk: URL
  private let root = FileManager.default.temporaryDirectory.appendingPathComponent("lar-sender-\(UUID().uuidString)")
  private var launches = 0
  /// Whether the keychain said, when the app was launched, that nobody is signed in.
  var isLaunchedByNobody = false
  /// How often the app was killed at a step.
  private(set) var kills = 0
  var during: @Sendable (URLRequest) async -> Void = { _ in }
  /// What the app's JavaScript is told.
  let words = Words()
  /// How many steps hold the app awake.
  let holds = Count()

  init() {
    server = TestServer(clock)
    disk = root.appendingPathComponent("0")
    limits.atOnce = 1
    limits.spare = 0
    try! FileManager.default.createDirectory(at: disk, withIntermediateDirectories: true)
  }

  deinit { try? FileManager.default.removeItem(at: root) }

  /// Starts the app on what the disk has now, and ends the launch before it.
  func launch(killAt: Int? = nil, on prepare: (URL) -> Void = { _ in }) {
    if !life.isOver {
      life.end()
      copyDisk()
    }
    life = Life(endsAt: killAt) { [weak self] in
      self?.kills += 1
      self?.copyDisk()
    }
    isLaunchedByNobody = (try? vault.read())?.valid == nil
    prepare(disk)

    let line = TestLine(server: server, life: life, during: during)
    keeper = SessionKeeper(vault: LaunchVault(vault: vault, life: life), line: line, now: { [clock] in clock.now })
    let tasks = TestTasks(system: system, life: life)
    station = Station(keeper: keeper, folder: disk, tasks: tasks) { [keeper, clock, limits, words, holds] queue, outbox in
      Sender(
        keeper: keeper!, line: line, tasks: tasks, queue: queue, outbox: outbox, clock: clock, limits: limits,
        stayAwake: {
          holds.add(1)
          return { holds.add(-1) }
        }, tell: { words.add($0) })
    }
    sender = try? station.sender()
  }

  /// What the killed app still writes goes to the copy it had, so the next launch finds the disk as
  /// it was at that moment.
  private func copyDisk() {
    launches += 1
    let next = root.appendingPathComponent("\(launches)")
    // In one step, as a file that the app still writes would be torn otherwise.
    precondition(clonefile(disk.path, next.path, 0) == 0, "the disk can't be cloned: \(errno)")
    disk = next
  }

  @discardableResult
  func signIn(_ user: String, at address: String? = nil) async -> Tokens {
    let tokens = server.signIn(user)
    let (core, server, station) = (server.core, address ?? server.address, station!)

    await run { _ in try? await station.signIn(tokens, server: server, convexUrl: core) }
    return tokens
  }

  /// Ends the session, as the app does when it is over or goes to another address of the server.
  func letGo() async {
    let station = station!
    await run { _ in try? await station.letGo() }
  }

  /// Runs something of the app, which never comes back if the app is killed meanwhile.
  func run(_ body: @escaping @Sendable (Sender) async -> Void) async {
    let (ran, sender) = (Flag(), sender!)

    Task {
      await body(sender)
      ran.set()
    }
    while !ran.isSet, !life.isOver { try? await Task.sleep(nanoseconds: 20_000) }
  }

  /// Waits until the app has nothing in hand, or was killed.
  func settle() async { await run { [life] in await $0.rests(in: life) } }

  func add(_ picks: TestPick...) async { await run { try? await $0.add(picks) } }

  func progress() async -> Progress {
    let got = Box<Progress>()

    await run { got.value = await $0.progress() }
    if got.value == nil { launch() }
    return if let value = got.value { value } else { await progress() }
  }

  /// Waits for what the app does on the side.
  func eventually(_ isSo: () -> Bool) async -> Bool {
    for _ in 0..<20_000 {
      if isSo() { return true }
      try? await Task.sleep(nanoseconds: 100_000)
    }
    return false
  }

  enum Ending: CaseIterable {
    case whole, cut, unseen, doubled, refused, strange
  }

  /// Has iOS work on one of its tasks.
  func work(on name: TaskName, _ ending: Ending = .whole) async {
    guard let job = system.take(name) else { return }

    if case .knock = name { return await end(name, server.answer(job.request)) }

    switch ending {
    case .whole:
      await end(name, server.answer(job.request, file: job.file))
    case .cut:
      // Some bytes arrive, and nobody answers.
      _ = server.answer(job.request, file: job.file.prefix(job.file.count / 2))
      await run { await $0.taskSent(name, Int64(job.file.count / 2)) }
      await end(name, .none)
    case .unseen:
      // The app is ended, the task ends, and iOS says nothing of it later.
      _ = server.answer(job.request, file: job.file)
      launch()
    case .doubled:
      let reply = server.answer(job.request, file: job.file)
      await end(name, reply)
      await settle()
      await end(name, reply)
    case .refused:
      await end(name, Reply(status: 502))
    case .strange:
      await end(name, Reply(status: 200, body: Data("<html>".utf8)))
    }
  }

  private func end(_ name: TaskName, _ reply: Reply) async { await run { await $0.taskEnded(name, reply) } }

  /// Lets the phone go on until nothing is on its way, launching the app again whenever it was killed.
  /// - Returns: Whether it came to an end.
  func finish(_ ending: () -> Ending = { .whole }) async -> Bool {
    for _ in 0..<400 {
      await settle()
      if life.isOver {
        expect(life.endedAtKnock || !system.names.isEmpty || !hasCopies, "nothing would wake the app that was killed")
        launch()
        continue
      }

      let progress = await progress()
      if !progress.going { return true }

      // Something outside of the app always has what is left, so the app may be ended now.
      let names = system.names
      expect(!names.isEmpty, "nothing would wake the app for \(progress.left.map(\.name))")

      if let name = fileTasks.first {
        await work(on: name, ending())
        continue
      }
      clock.move(by: 61)
      if let knock = names.first, let job = system.job(knock), job.notBefore <= clock.now {
        await work(on: knock)
      }
    }
    return false
  }

  /// The files that iOS has.
  var fileTasks: [TaskName] { system.names.filter { if case .file = $0 { return true } else { return false } } }

  /// Whether files wait on the disk that are safe to go on with.
  private var hasCopies: Bool {
    let queue = try? Queue(at: disk.appendingPathComponent("queue.sqlite"))
    return ((try? queue?.load())?.items ?? []).contains { !$0.isOver && $0.kept != nil }
  }

  /// The names of what is in the outbox now.
  var outbox: [String] {
    let outbox = disk.appendingPathComponent("outbox")
    return (try? FileManager.default.subpathsOfDirectory(atPath: outbox.path)) ?? []
  }
}

extension Sender {
  func progress() async -> Progress { await told().progress }

  /// Sends what was picked already.
  func add(_ picks: [Pick]) async throws { _ = try await add { picks } }

  /// Has it go on, and comes back once it has nothing in hand, or was killed.
  func rests(in life: Life) async {
    await afterwards {}
    while !inHand.isEmpty || isAsking, !life.isOver { try? await Task.sleep(nanoseconds: 20_000) }
  }
}

final class Box<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var kept: Value?

  var value: Value? {
    get { lock.withLock { kept } }
    set { lock.withLock { kept = newValue } }
  }
}

final class Count: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  private var ends = 0

  var now: Int { lock.withLock { count } }
  /// How often it came back to nothing.
  var timesOver: Int { lock.withLock { ends } }

  func add(_ more: Int) {
    lock.withLock {
      count += more
      if count == 0 { ends += 1 }
    }
  }
}

final class Words: @unchecked Sendable {
  private let lock = NSLock()
  private var told: [Told] = []

  var all: [Told] { lock.withLock { told } }
  func add(_ word: Told) { lock.withLock { told.append(word) } }
}

final class Flag: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false

  var isSet: Bool { lock.withLock { value } }
  func set() { lock.withLock { value = true } }

  /// Sets it, for the first who does.
  func takes() -> Bool {
    lock.withLock {
      defer { value = true }
      return !value
    }
  }
}

/// A drawn photo's bytes: none real, each its own.
func drawn(_ seed: Int, bytes: Int = 64) -> Data { Data((0..<bytes).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ seed &* 7 &+ seed >> 5) }) }
