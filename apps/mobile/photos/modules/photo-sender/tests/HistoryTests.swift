import Foundation

/// A phone on which anything happens in any order, as a seed decides, and what must hold all the while:
/// - A token goes only to an address where its person signed in, and nothing at all goes to one that
///   the app left. A session is renewed at its own core alone.
/// - Nobody's photo gets into another's vault.
/// - While someone is signed in, something wakes the app as long as photos wait. With nobody signed in
///   iOS has no task, also right after a launch.
/// - Each photo ends in its person's vault, or in the list with a reason, or a step forgot it that
///   says so.
private final class History: @unchecked Sendable {
  /// A person at a server, whose vault has photos of theirs alone.
  struct Vault: Hashable {
    let core: String
    let user: String
  }

  struct Photo {
    /// What its files are called but for their endings.
    let name: String
    let files: [Data]
    let vault: Vault
  }

  /// Holds one request on its way until it is let go on.
  final class Gate: @unchecked Sendable {
    let isHolding = Flag()
    let mayGo = Flag()
  }

  let phone = Phone()
  let other: TestServer
  /// What was done, to read when something does not hold.
  private(set) var steps: [String] = []
  private(set) var faults: [String] = []
  private var random: Seeded
  private let lock = NSLock()
  /// Where requests may go now, and where the core is that may renew the session.
  private var address: String?
  private var core: String?
  /// The tasks of who left, or of an address that was left. Whatever they bring says nothing.
  private var void: Set<TaskName> = []
  /// Where each session's person signed in with it.
  private var places: [String: Set<String>] = [:]
  /// Those that must come to an end that is known.
  private var photos: [Photo] = []
  /// The hashes of all that each person picked.
  private var picked: [Vault: Set<String>] = [:]
  /// Who is signed in, or was last.
  private var vault: Vault
  private var tokens: Tokens?
  private var gate: Gate?
  private var drawings = 0
  private var isSessionOver = false

  private static let home = "http://lar.test"
  private static let second = "http://second.test"
  private static let elsewhere = "http://other.test"

  init(_ seed: UInt64) {
    random = Seeded(seed)
    other = TestServer(phone.clock, at: History.elsewhere)
    vault = Vault(core: phone.server.core, user: "ann")
    phone.server.elsewhere["other.test"] = other
    phone.limits.atOnce = Int.random(in: 1...3, using: &random)
    phone.limits.withSystem = Int.random(in: 1...3, using: &random)
    phone.server.starts = { [weak self] in self?.starts($0) }
    phone.system.starts = { [weak self] in self?.starts($0) }
    phone.during = { [weak self] _ in
      guard let self, let held = lock.withLock({ self.gate }), held.isHolding.takes() else { return }
      while !held.mayGo.isSet { try? await Task.sleep(nanoseconds: 50_000) }
    }
  }

  /// - Returns: What did not hold.
  func run() async -> [String] {
    phone.launch()
    await signIn()
    await pick()

    for _ in 0..<Int.random(in: 8...30, using: &random) where faults.isEmpty {
      await step()
      await calm()
      await revive()
      await check()
    }
    if faults.isEmpty { await end() }
    return faults
  }

  // MARK: what happens

  private func step() async {
    // To leave while a request is on its way is the order that most can go wrong in.
    if gate?.isHolding.isSet == true, Int.random(in: 0..<3, using: &random) == 0 {
      return await leave(random: Int.random(in: 0..<5, using: &random))
    }
    // So is a late word of the last tasks, before anyone is back.
    if tokens == nil, Int.random(in: 0..<3, using: &random) == 0 { return await hearLate() }
    switch Int.random(in: 0..<100, using: &random) {
    case 0..<14: await pick()
    case 14..<38: await work()
    case 38..<48: await hearLate()
    case 48..<55: note("time") { phone.clock.move(by: [1, 61, 700].randomElement(using: &random)!) }
    case 55..<62: await hold()
    case 62..<67: release()
    case 67..<72: await relaunch(killAt: Int.random(in: 1...25, using: &random))
    case 72..<76: note("server") { server.isDown.toggle() }
    case 76..<78: note("room") { server.isFull.toggle() }
    case 78..<81: endSession()
    case 81..<90: await leave(random: Int.random(in: 0..<5, using: &random))
    case 90..<92: await ask("stop", { await $0.stop() }, forgets: { _ in true })
    case 92..<94: await drop()
    case 94..<96: await ask("try again") { await $0.tryAgain() }
    case 96..<98: await ask("clear") { await $0.clearDone() }
    default: await ask("open") { await $0.resume() }
    }
  }

  private var server: TestServer { vault.core == other.core ? other : phone.server }

  private func pick() async {
    guard tokens != nil, !phone.life.isOver else { return }

    for _ in 0..<Int.random(in: 1...3, using: &random) {
      drawings += 1
      let isLive = Int.random(in: 0..<4, using: &random) == 0
      let files = (0..<(isLive ? 2 : 1)).map { part in
        Data("\(drawings).\(part)|".utf8) + drawn(drawings, bytes: Int.random(in: 0..<90, using: &random))
      }
      let photo = Photo(name: "\(drawings)", files: files, vault: vault)
      picked[vault, default: []].formUnion(files.map(sha))
      let named = [".jpg", ".mov"].map { photo.name + $0 }
      let pick = TestPick(
        zip(named, files).map { ($0, $1) }, life: phone.life, fails: Int.random(in: 0..<12, using: &random) == 0)

      steps.append("pick \(photo.name)\(isLive ? " live" : "")")
      let isTaken = Flag()
      await phone.run {
        guard (try? await $0.add([pick])) != nil else { return }
        isTaken.set()
      }
      // One that the app was killed over may be there or not, and is not said to be.
      if isTaken.isSet, !phone.life.isEnding { photos.append(photo) }
    }
  }

  private func work() async {
    guard let name = phone.system.names.randomElement(using: &random) else { return }
    if case .knock = name, let job = phone.system.job(name), job.notBefore > phone.clock.now {
      phone.clock.move(by: job.notBefore.timeIntervalSince(phone.clock.now))
    }
    // What is told twice is told again after the app came to rest, which it can't while a request is held.
    let ending = Phone.Ending.allCases.filter { gate == nil || $0 != .doubled }.randomElement(using: &random)!
    steps.append("work \(name) \(ending)")
    await phone.work(on: name, ending)
  }

  /// Has the phone hear of a task that is over, and that may have got there all the same. Most often it is
  /// one of the last.
  private func hearLate() async {
    let past = Bool.random(using: &random) ? phone.system.past : phone.system.past.suffix(2)
    guard let (name, job) = past.randomElement(using: &random) else { return }
    let made = [Reply.none, Reply(status: 404), phone.server.refuse(404, "not_found"), phone.server.refuse(500, "internal"),
      phone.server.refuse(401, "unauthenticated")]
    // Who answers at an address that was left may be anyone, and say anything.
    let lie = Reply(status: 200, body: Data(#"{"kind":"done","photoId":"p","had":false,"restored":false}"#.utf8))
    let reply =
      void.contains(name) && Bool.random(using: &random)
      ? lie
      : Bool.random(using: &random) ? phone.server.answer(job.request, file: job.file) : made.randomElement(using: &random)!
    let isEnd = Int.random(in: 0..<3, using: &random) > 0

    steps.append("late \(name) \(isEnd ? "\(reply.status)" : "sent")")
    await phone.run { if isEnd { await $0.taskEnded(name, reply) } else { await $0.taskSent(name, 1) } }
  }

  private func hold() async {
    guard gate == nil else { return }
    // Half of the time a token ends first, so that what is held may be a renewal.
    let isLate = Bool.random(using: &random)
    steps.append(isLate ? "time, hold" : "hold")
    if isLate { phone.clock.move(by: 700) }
    lock.withLock { gate = Gate() }
  }

  private func release() {
    guard let held = gate else { return }
    steps.append("let go on")
    held.mayGo.set()
    lock.withLock { gate = nil }
  }

  private func relaunch(killAt: Int? = nil) async {
    steps.append("launch\(killAt.map { ", killed at \($0)" } ?? "")")
    phone.launch(killAt: killAt)
    if phone.isLaunchedByNobody { leaves() }
    await look()
  }

  /// The app shows how the photos go as soon as it opens, before it goes on with any.
  private func look() async {
    let isOpen = Flag()
    await phone.run {
      _ = await $0.progress()
      isOpen.set()
    }
    if isOpen.isSet, phone.isLaunchedByNobody, !phone.life.isOver, !phone.system.names.isEmpty {
      fault("tasks go on after a launch without a session")
    }
  }

  /// From here on nothing goes anywhere, and what went on says nothing.
  private func leaves() {
    at(nil)
    void.formUnion(phone.system.names + phone.system.past.map { $0.0 })
  }

  private func endSession() {
    guard let tokens, let kept = try? phone.vault.read()?.tokens ?? tokens else { return }
    steps.append("the session ends")
    server.endSession(of: kept)
    isSessionOver = true
  }

  /// The person signs out, or goes to an address of this server or another, or their session is over.
  /// Somebody signs in after it, or nobody for now.
  private func leave(random way: Int) async {
    if tokens != nil {
      let isForgotten = way < 2
      let kill = Int.random(in: 0..<3, using: &random) == 0 ? Int.random(in: 1...4, using: &random) : nil
      steps.append((isForgotten ? "sign out" : "let go") + (kill.map { ", killed after \($0)" } ?? ""))
      phone.life.ends(after: kill)
      let station = phone.station!
      await phone.run { _ in if isForgotten { try? await station.forget() } else { try? await station.letGo() } }
      if isForgotten { photos = [] }
      guard !phone.life.isOver else { return }
      phone.life.ends(after: nil)
      leaves()
      tokens = nil
    }
    await calm()
    await check()
    if !phone.life.isOver, Int.random(in: 0..<4, using: &random) > 0 { await signIn() }
  }

  private func signIn(asLast: Bool = false) async {
    let isOther = asLast ? vault.core == other.core : Int.random(in: 0..<5, using: &random) == 0
    let user = asLast ? vault.user : Int.random(in: 0..<4, using: &random) == 0 ? "bob" : "ann"
    let place = isOther ? History.elsewhere : [History.home, History.second].randomElement(using: &random)!
    let next = Vault(core: isOther ? other.core : phone.server.core, user: user)
    let signed = (isOther ? other : phone.server).signIn(user)
    let station = phone.station!

    steps.append("\(user) signs in at \(place)")
    _ = lock.withLock { places[Claims(signed.token)!.subject, default: []].insert(place) }
    leaves()
    at(place, core: next.core)
    phone.isLaunchedByNobody = false
    (tokens, isSessionOver) = (signed, false)
    photos.removeAll { $0.vault != next }
    vault = next
    await phone.run { _ in try? await station.signIn(signed, server: place, convexUrl: next.core) }
  }

  private func drop() async {
    guard let photo = await phone.progress().left.randomElement(using: &random) else { return }
    await ask("drop \(photo.name)", { await $0.drop([photo.id]) }, forgets: { [self] in $0.name == stem(photo.name) })
  }

  private func ask(
    _ what: String, _ act: @escaping @Sendable (Sender) async -> Void, forgets: (Photo) -> Bool = { _ in false }
  ) async {
    steps.append(what)
    await phone.run(act)
    photos.removeAll(where: forgets)
  }

  private func stem(_ name: String) -> String { (name as NSString).deletingPathExtension }

  private func note(_ what: String, _ act: () -> Void) {
    steps.append(what)
    act()
  }

  /// Launches an app that was killed, with who the keychain says is signed in.
  private func revive() async {
    guard phone.life.isOver else { return }
    let record = try? phone.vault.read()
    if record?.valid == nil { leaves() } else { at(record?.server, core: record?.owner.core) }
    tokens = record?.tokens
    // A change of persons that was cut short may have gone either way.
    if let owner = record?.owner {
      let kept = Vault(core: owner.core, user: owner.userId)
      if kept != vault { photos = [] }
      vault = kept
    } else {
      photos = []
    }
    await relaunch()
    await ask("open") { await $0.resume() }
    await calm()
  }

  // MARK: what must hold

  private func fault(_ what: String) { lock.withLock { faults += [what] } }

  private func at(_ place: String?, core: String? = nil) { lock.withLock { (address, self.core) = (place, core) } }

  private func starts(_ request: URLRequest) {
    let url = request.url!
    let host = "\(url.scheme!)://\(url.host!)"

    lock.withLock {
      if url.path.hasPrefix("/convex") {
        let sent = String(data: request.httpBody!, encoding: .utf8)!
        if core != "\(host)/convex" { faults.append("a renewal went to \(host) while the core is \(core ?? "none")") }
        if !sent.contains("@\(url.host!)\"") { faults.append("a refresh token of another server went to \(host)") }
        return
      }
      if host != address { faults.append("\(request.httpMethod!) \(url) began while the app is at \(address ?? "none")") }
      guard let token = request.value(forHTTPHeaderField: "Authorization")?.dropFirst("Bearer ".count) else { return }
      let subject = Claims(String(token))!.subject
      if places[subject]?.contains(host) != true { faults.append("the token of \(subject) went to \(host)") }
    }
  }

  /// Waits until the app has nothing in hand but a request that is held.
  private func calm() async {
    let idle = Flag()
    let (sender, life) = (phone.sender!, phone.life)
    Task {
      await sender.rests(in: life)
      idle.set()
    }
    let isReady = { [self] in idle.isSet || phone.life.isOver || gate?.isHolding.isSet == true }
    if !(await phone.eventually(isReady)) { fault("the app never comes to rest") }
  }

  private func check() async {
    guard !phone.life.isOver, gate?.isHolding.isSet != true else { return }

    for (server, core) in [(phone.server, phone.server.core), (other, other.core)] {
      if server.reused > 0 { fault("a refresh token was used twice") }
      for (user, kept) in server.vaults {
        let own = picked[Vault(core: core, user: user)] ?? []
        if !own.isSuperset(of: kept.keys) { fault("\(user) at \(core) has a photo of someone else's") }
      }
    }

    if tokens == nil || phone.isLaunchedByNobody {
      if !phone.system.names.isEmpty { fault("tasks go on while nobody is signed in") }
    } else if !isSessionOver, await phone.progress().going, phone.system.names.isEmpty, !phone.life.isOver {
      fault("nothing would wake the app")
    }
  }

  /// Sets all right that is wrong, has the person whose photos wait sign in, and lets it come to an end.
  private func end() async {
    release()
    for each in [phone.server, other] { (each.isDown, each.isFull) = (false, false) }
    // From here on nothing ends the app, and no launch helps it on.
    phone.life.ends(after: nil)
    await calm()
    await check()
    await revive()
    if tokens != nil, isSessionOver {
      let station = phone.station!
      await phone.run { _ in try? await station.letGo() }
      leaves()
      tokens = nil
    }
    if tokens == nil { await signIn(asLast: true) }
    await calm()
    steps.append("the end")
    guard await phone.finish() else { return fault("it does not come to an end") }

    let progress = await phone.progress()
    let named = Set(progress.failures.map { stem($0.name) })
    let kept = Set(server.vaults[vault.user]?.keys.map { $0 } ?? [])
    for photo in photos where !named.contains(photo.name) && !kept.isSuperset(of: photo.files.map(sha)) {
      fault("\(photo.name) is neither in the vault nor in the list")
    }
    await check()
  }
}

/// Runs `act` for each seed, some at once. `SEEDS=7` or `SEEDS=1-5000` runs others than `seeds`.
private func each(_ seeds: ClosedRange<UInt64>, _ act: @escaping @Sendable (UInt64) async -> Void) async {
  let asked = (ProcessInfo.processInfo.environment["SEEDS"] ?? "").split(separator: "-").compactMap { UInt64($0) }
  var left = (asked.isEmpty ? seeds : asked[0]...asked.last!).makeIterator()

  await withTaskGroup(of: Void.self) { group in
    for _ in 0..<12 { if let seed = left.next() { group.addTask { await act(seed) } } }
    while await group.next() != nil { if let seed = left.next() { group.addTask { await act(seed) } } }
  }
}

func historyTests() async {
  await test("whatever happens in whatever order, no photo is lost, and none goes astray") {
    await each(1...300) { seed in
      let history = History(seed)
      let faults = await history.run()
      expect(faults.isEmpty, "seed \(seed): \(faults.joined(separator: "; "))\n       \(history.steps.joined(separator: ", "))")
    }
  }
}

func endingTests() async {
  await test("any way a task may end brings every photo into the vault") {
    await each(1...150) { seed in
      var random = Seeded(seed)
      let phone = Phone()
      phone.limits.atOnce = 2
      phone.launch()
      await phone.signIn("ann")
      let files = (0..<4).map { drawn(Int(seed) * 10 + $0, bytes: 1 + Int.random(in: 0..<90, using: &random)) }

      for (nth, file) in files.enumerated() { await phone.add(TestPick(("\(nth).jpg", file), life: phone.life)) }
      await phone.settle()

      var troubles = 12
      var strangers = 0
      let isOver = await phone.finish {
        guard troubles > 0 else { return .whole }
        troubles -= 1
        if Int.random(in: 0..<4, using: &random) == 0 { phone.clock.move(by: 700) }
        phone.server.isDown = Int.random(in: 0..<6, using: &random) == 0
        if phone.server.isDown { Task { phone.server.isDown = false } }
        let ending = Phone.Ending.allCases.randomElement(using: &random)!
        // A few in a row are a proxy that takes nothing, and no other network.
        if ending == .strange { strangers += 1 }
        return ending == .strange && strangers > 3 ? .cut : ending
      }

      expect(isOver, "seed \(seed) came to an end")
      equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), Set(files.map(sha)), "seed \(seed)")
      equal(phone.server.reused, 0, "seed \(seed) renewals")
      equal(phone.outbox, [], "seed \(seed) outbox")
    }
  }
}
