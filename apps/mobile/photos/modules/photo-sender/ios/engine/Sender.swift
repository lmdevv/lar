import Foundation

/// Something a person picked, which the system hands over while the app runs and only then.
protocol Pick: Sendable {
  var name: String { get }
  /// Puts its files into `folder`, as they are, under their own names and dates.
  func read(into folder: URL) async throws
}

/// The time, and waiting for it.
protocol Clock: Sendable {
  var now: Date { get }
  /// May come back earlier, so what was waited for is looked at again.
  func sleep(until: Date) async
}

struct SystemClock: Clock {
  var now: Date { Date() }

  func sleep(until: Date) async {
    try? await Task.sleep(nanoseconds: UInt64(min(max(0, until.timeIntervalSinceNow), 3600) * 1e9))
  }
}

/// What was written down can't be read now. The app shows the person these words.
struct Unread: LocalizedError {
  var errorDescription: String? { "Your uploads can’t be read right now. Try again." }
}

/// iOS did not show its picker. The app shows the person these words.
struct NotShown: LocalizedError {
  var errorDescription: String? { "The photo picker didn’t open. Try again." }
}

struct Limits: Sendable {
  /// How many files are read, hashed, started, or asked about at once.
  var atOnce = 4
  /// How many files iOS is given at most. The server lets a vault have 100 unfinished uploads, and
  /// other devices of the person may send too.
  var withSystem = 60
  /// No more is read into the outbox while it holds this much.
  var outbox: Int64 = 4 << 30
  /// How much of the phone's room is left alone.
  var spare: Int64 = 1 << 30
  /// How long the token is good for at the least that a task begins with. It may wait in line.
  var tokenGoodFor: TimeInterval = 300
  /// The first wait for iOS to wake the app; it doubles each time nobody answers.
  var knock: TimeInterval = 60
  var longestKnock: TimeInterval = 3600
}

/// Sends files into a person's vault, each from wherever its `Item` says it is. The copies may be all
/// that is left of a photo, so none is deleted for want of something to read. While a file is neither
/// over nor with iOS, a knock is (`setKnock`), so something brings the app back whatever ended it.
actor Sender {
  private let keeper: SessionKeeper
  private let line: Line
  private let tasks: Tasks
  private let queue: Queue
  private let outbox: Outbox
  private let clock: Clock
  private let limits: Limits
  private let stayAwake: @Sendable () -> @Sendable () -> Void
  private let tell: @Sendable (Told) -> Void

  private var items: [Item] = []
  private var picks: [String: Pick] = [:]
  /// The photos whose copy is whole and was not hashed yet, as after the app was ended in between.
  private var copies: Set<String> = []
  /// How many bytes of each file iOS sent in its task.
  private var sent: [String: Int64] = [:]
  /// The steps that are being taken, by their files. One that is not here any more is void.
  private(set) var inHand: [String: Hand] = [:]
  /// What is asked of the server beside them.
  private var asides: [String: Task<Void, Never>] = [:]
  private var opening: Task<Void, Never>?
  private var timer: Task<Void, Never>?
  /// Files of this many bytes or more would only meet the same trouble, until they are tried again.
  private var refusal: (from: Int64, trouble: Trouble)?
  /// Lar was not reached. Until it is, nothing is sent but the question whether it is there.
  private var isAway = false
  /// When that is asked next, how often it was in vain, and whether it is asked now.
  private var asksAt: Date?
  private var vain = 0
  private(set) var isAsking = false
  /// Nobody is signed in whose files these are. They wait for that person.
  private var isHeld = false
  /// Counts who came and went, and by which address (`begins`).
  private var turn = 0
  /// The media server's address, by which the person who is signed in came to it; none while nobody is.
  private var server: String?
  /// The ID of their session.
  private var session: String?
  /// Whose photos these are, also while their session is over, and how often that changed.
  private var owner: Owner?
  private var owners = 0
  /// Who is signed in or the queue could not be read, as on a phone that was not unlocked since it
  /// started, so nothing is known. It is read again the next time that anything happens.
  private var isUnread = false
  private var knock: TaskName?
  private var knocks = 0
  /// How much room the phone had when it was last asked.
  private var free: (bytes: Int64, at: Date)?
  private var lastTold: Told?
  private var tellings = 0
  private var toldAt = Date.distantPast

  init(
    keeper: SessionKeeper, line: Line, tasks: Tasks, queue: Queue, outbox: Outbox,
    clock: Clock = SystemClock(), limits: Limits = Limits(),
    stayAwake: @escaping @Sendable () -> @Sendable () -> Void = { {} },
    tell: @escaping @Sendable (Told) -> Void = { _ in }
  ) {
    self.keeper = keeper
    self.line = line
    self.tasks = tasks
    self.queue = queue
    self.outbox = outbox
    self.clock = clock
    self.limits = limits
    self.stayAwake = stayAwake
    self.tell = tell
  }

  // MARK: what the app asks

  /// Goes on with what there is, and asks a server that was away again now. Safe to call at any time.
  func resume() async {
    await open()
    isHeld = server == nil
    endWaits()
    goOn()
  }

  /// Has the person who is signed in pick, and sends that after what waits. Fails when nothing can be read.
  ///
  /// iOS hands over what they picked a while after they are done, and it is nowhere else until it is written
  /// down here. So this holds the app awake all that time, as they may leave it at once. What they picked is
  /// theirs: it waits for them when their session ends first, and is nobody's once they signed out or another
  /// person came, also when they are back by then.
  ///
  /// - Returns: Whether they picked anything.
  func add(_ pick: @Sendable () async throws -> [Pick]) async throws -> Bool {
    let sleep = stayAwake()
    defer { sleep() }

    await open()
    guard !isUnread else { throw Unread() }
    let owners = owners
    let picked = try await pick()
    if let owner, owners == self.owners, !picked.isEmpty { add(picked, of: owner) }
    return !picked.isEmpty
  }

  private func add(_ picked: [Pick], of owner: Owner) {
    // With nothing on its way a new count begins, in which only what failed stays.
    if !items.contains(where: { !$0.isOver }) {
      refusal = nil
      remove { $0.trouble == nil }
    }

    var place = (items.last?.place ?? 0).rounded(.up)
    let added = picked.map { pick in
      let photo = owner.mark + UUID().uuidString
      picks[photo] = pick
      place += 1
      return Item(owner: owner, photo: photo, place: place, name: pick.name)
    }

    items += added
    write(added)
    goOn()
  }

  /// Tries everything again that failed and may go through now.
  func tryAgain() async {
    await open()
    refusal = nil
    for id in items.filter({ $0.trouble?.again == true }).map(\.id) {
      change(id) { $0.triesAgain() }
      if let item = self[id], isGone(item) { change(id) { $0.fails(Trouble(.gone)) } }
    }
    goOn()
  }

  /// Takes photos out of the line, by the IDs that `Progress` gives.
  func drop(_ photos: Set<String>) async {
    await open()
    await end { photos.contains($0.photo) }
  }

  /// Takes out everything that is on its way.
  func stop() async {
    await open()
    let going = Set(items.filter { !$0.isOver }.map(\.photo))
    await end { going.contains($0.photo) }
  }

  /// Forgets what is in the vault, once the person has heard of it and nothing else goes.
  func clearDone() async {
    await open()
    guard !items.contains(where: { !$0.isOver }) else { return }

    remove { $0.trouble == nil }
    goOn()
  }

  /// Takes out everything that is over, also the photos that were not sent.
  func clear() async {
    await open()
    let going = Set(items.filter { !$0.isOver }.map(\.photo))
    await end { !going.contains($0.photo) }
  }

  /// Hands the phone to `owner`, who came to the server at `address` in `session`. Forgets everything that
  /// is not theirs. Nobody's is with nil.
  func handTo(_ owner: Owner?, at address: String?, in session: String?) async {
    await open()
    let void = begins(at: address, in: session)
    if owner != self.owner { (self.owner, owners) = (owner, owners + 1) }

    remove { $0.owner != owner }
    if isUnread, owner == nil { try? queue.begin(with: []) }
    outbox.clean(keeping: owner)
    await tasks.cancel(void)
    goOn()
  }

  /// Sends nothing more, as nobody is signed in. What was picked waits for its person.
  func letGo() async {
    await open()
    await tasks.cancel(begins(at: nil, in: nil))
    goOn()
  }

  func told() async -> Told {
    await open()
    return telling(progress)
  }

  /// Calls `done`, by which iOS may put the app to sleep, once it took in all that iOS told. iOS gives a
  /// wake half a minute, and what waits may take longer. So it does not wait for that: each step that
  /// goes on holds the app awake by itself for as long as iOS lets it (`stayAwake`).
  func afterwards(_ done: @Sendable () -> Void) async {
    await open()
    goOn()
    done()
  }

  // MARK: what iOS tells

  func taskEnded(_ name: TaskName, _ reply: Reply) async {
    await open()

    switch name {
    case .knock:
      // One that was called off says nothing.
      guard name == knock else { return }
      knock = nil
      if !reply.isLarsHealth { knocks += 1 }
      learns(reply.isLarsHealth ? .isReached : .isAway(until: clock.now + 1))
    case .file(let id, let attempt):
      let answer = Answer(reply, to: .bytes)
      var counts = false
      change(id) { counts = $0.hearsTask(attempt, answer, at: clock.now) }
      guard counts, let item = self[id] else { return }

      sent[id] = nil
      if let kept = item.kept { outbox.dropRests(of: kept) }
      switch answer {
      case .away: learns(.isAway(until: item.waitsUntil))
      case .strange: break
      default: learns(.isReached)
      }
    }

    goOn()
  }

  func taskSent(_ name: TaskName, _ bytes: Int64) async {
    await open()
    guard case .file(let id, let attempt) = name, let item = self[id], item.isWithSystem, item.attempt == attempt
    else { return }

    sent[id] = bytes
    if isAway {
      // Somebody takes them, so it is asked soon who that is.
      asksAt = min(asksAt ?? clock.now, clock.now + 1)
      setTimer(at: clock.now)
    }
    // iOS tells this far more often than anyone looks.
    if clock.now.timeIntervalSince(toldAt) >= 0.25 { say() }
  }

  // MARK: the launch

  private func open() async {
    if opening == nil { opening = Task { await self.load() } }
    await opening?.value
  }

  /// Reads what is written down, and sets it right by what the phone really has.
  private func load() async {
    let record: SessionRecord?
    let isWhole: Bool
    do {
      record = try await keeper.record()
      (items, isWhole) = try queue.load()
      isUnread = false
    } catch {
      isUnread = true
      opening = nil
      return
    }

    owner = record?.owner
    server = record?.valid == nil ? nil : record?.server
    session = (record?.valid).flatMap { Claims($0.token)?.sessionId }
    isHeld = server == nil

    if !isWhole {
      findCopies(of: owner)
      try? queue.begin(with: items)
    }
    remove { $0.owner != owner }
    outbox.clean(keeping: Set(items.map(\.photo)))
    copies = Set(owner.map(outbox.photos) ?? [])
    // The app may have been ended after a file's end was written down, and before its copy was deleted.
    for item in items where item.isInVault || item.trouble?.again == false {
      if let kept = item.kept { outbox.drop(kept) }
    }

    // The app may also have been ended after the session, and before what went on with it.
    let live = isHeld ? [] : await tasks.live()
    knock = live.first { if case .knock = $0 { return true } else { return false } }

    var changed: [Item] = []
    for index in items.indices where !items[index].isOver {
      let before = items[index]
      if !live.contains(.file(before.id, attempt: before.attempt)) { items[index].lostTask() }
      if isHeld { items[index].leaves() }
      if isGone(before) { items[index].fails(Trouble(.gone)) }
      if items[index] != before { changed.append(items[index]) }
    }
    write(changed)

    var known = Set(items.filter(\.isWithSystem).map { TaskName.file($0.id, attempt: $0.attempt) })
    if let knock { known.insert(knock) }
    await tasks.cancel { [known] in !known.contains($0) }
  }

  /// Begins a turn, in which files go to `address` in `session`, or nowhere with nil. All that was on its
  /// way in the last one is void from here on: the steps are in hand no more, and the tasks have old numbers.
  /// - Returns: The tasks to end. Of a queue that can't be read nobody knows them, so that is all.
  private func begins(at address: String?, in session: String?) -> @Sendable (TaskName) -> Bool {
    let void = Set(items.filter(\.isWithSystem).map { TaskName.file($0.id, attempt: $0.attempt) } + [knock].compactMap { $0 })

    turn += 1
    (server, self.session, knock, isHeld) = (address, session, nil, address == nil)
    (isAway, isAsking, vain, knocks, refusal) = (false, false, 0, 0, nil)

    for aside in asides.values { aside.cancel() }
    asides = [:]
    // What is copied goes on, as it is the phone's own matter.
    for (id, hand) in inHand where self[id]?.stage != .reading {
      hand.task.cancel()
      inHand[id] = nil
    }

    let given = items.indices.filter { items[$0].attempt > 0 && !items[$0].isInVault }
    for index in given { items[index].leaves() }
    write(given.map { items[$0] })
    endWaits()

    return { [isUnread] in isUnread || void.contains($0) }
  }

  /// The files of a photo that are written down, by their paths.
  private func known(of photo: String) -> Set<String> {
    Set(items.lazy.filter { $0.photo == photo }.compactMap { $0.kept?.path })
  }

  /// Takes the copies that the queue does not name back in line, also one file of a Live Photo alone.
  private func findCopies(of owner: Owner?) {
    guard let owner else { return }
    let known = Set(items.compactMap { $0.kept?.path })
    let unread = Set(items.filter { $0.stage == .reading }.map(\.photo))

    for photo in outbox.photos(of: owner) where !unread.contains(photo) {
      guard let paths = try? outbox.paths(of: photo), !known.isSuperset(of: paths) else { continue }
      items.append(Item(owner: owner, photo: photo, place: (items.last?.place ?? 0).rounded(.up) + 1, name: "Photo"))
    }
  }

  /// What was picked and never read can only be picked again once the app was ended.
  private func isGone(_ item: Item) -> Bool {
    item.stage == .reading && picks[item.photo] == nil && !copies.contains(item.photo)
  }

  // MARK: the steps

  /// Takes the next files in hand, and sees to what wakes the app if it is ended now.
  private func goOn() {
    // What is not due by this time is waited for from this time, so nothing falls in between.
    let now = clock.now
    var blocked: Set<String> = []

    while inHand.count < limits.atOnce, let item = next(at: now, &blocked) {
      let sleep = stayAwake()

      // A part that was made before the app was ended is sent by nobody.
      if case .send = item.step, let kept = item.kept { outbox.dropRests(of: kept) }
      let task = Task { [turn] in
        let end = await self.take(item)
        self.finish(item, end, in: turn)
        self.goOn()
        sleep()
      }
      inHand[item.id] = Hand(turn: turn, task: task)
    }

    // The outbox is full of what failed, and nothing will make room.
    if !isHeld, inHand.isEmpty, !blocked.isEmpty, !items.contains(where: { !$0.isOver && $0.stage != .reading }) {
      // Room at the server is no matter of theirs: nobody knows yet how large they are.
      let trouble = refusal.map(\.trouble).flatMap { $0.reason.meets == .all ? $0 : nil } ?? Trouble(.phone)
      for id in blocked { change(id) { $0.fails(trouble) } }
    }

    askWhetherAway(at: now)
    setTimer(at: now)
    setKnock()
    say()
  }

  /// The next file to take in hand. Copying what was picked comes first, as it is lost if the app is
  /// ended before. One hand is left to send.
  private func next(at now: Date, _ blocked: inout Set<String>) -> Item? {
    let reading = items.filter { inHand[$0.id] != nil && $0.stage == .reading }.count
    let isReadersTurn = reading < max(1, limits.atOnce - 1)

    return (isReadersTurn ? nextToRead(&blocked) : nil) ?? nextToSend(at: now) ?? nextToRead(&blocked)
  }

  /// The next one to copy or hash. Those that only room is missing for are `blocked`.
  private func nextToRead(_ blocked: inout Set<String>) -> Item? {
    let waiting = items.filter { $0.stage == .reading && inHand[$0.id] == nil && !blocked.contains($0.id) }
    guard !waiting.isEmpty else { return nil }

    if !copies.isEmpty, let copied = waiting.first(where: { copies.contains($0.photo) }) { return copied }
    if copied < limits.outbox, hasFree() { return waiting[0] }

    blocked.formUnion(waiting.map(\.id))
    return nil
  }

  /// Whether the phone has room to spare. iOS takes some milliseconds to say, which adds up over
  /// thousands of photos, so it is asked once a second.
  private func hasFree() -> Bool {
    let now = clock.now
    if let free, abs(now.timeIntervalSince(free.at)) < 1 { return free.bytes > limits.spare }

    let bytes = outbox.free
    free = (bytes, now)
    return bytes > limits.spare
  }

  /// How many bytes the copies have that were not sent, or may be tried again.
  private var copied: Int64 {
    items.reduce(0) { $0 + ($1.isInVault || $1.trouble?.again == false ? 0 : $1.kept?.bytes ?? 0) }
  }

  private func nextToSend(at now: Date) -> Item? {
    guard !isHeld, !isAway else { return nil }

    let hasRoom = items.filter { $0.isOpen || inHand[$0.id] != nil }.count < limits.withSystem

    for item in items where inHand[item.id] == nil && item.waitsUntil ?? now <= now {
      switch item.step {
      case .ask, .send:
        return item
      case .start:
        if let refusal, let kept = item.kept, kept.bytes >= refusal.from {
          change(item.id) { $0.fails(refusal.trouble) }
        } else if hasRoom, !isTwin(item) {
          return item
        }
      case nil:
        continue
      }
    }

    return nil
  }

  /// Whether the same bytes are on their way already. The server has one upload for them, so a second
  /// file waits, and then hears that the vault has it.
  private func isTwin(_ item: Item) -> Bool {
    items.contains {
      $0.id != item.id && $0.owner == item.owner && $0.kept?.sha256 == item.kept?.sha256
        && ($0.isOpen || (inHand[$0.id] != nil && !$0.isOver))
    }
  }

  /// A step that is being taken.
  struct Hand {
    let turn: Int
    let task: Task<Void, Never>
    /// The server is asked to begin an upload. Its answer says which, and so which to give up.
    var isStarting = false
  }

  /// Takes a file out of hand that is over or gone. Its step ends, but for a start that is on its way.
  private func letGo(of id: String) {
    guard let hand = inHand.removeValue(forKey: id), !hand.isStarting else { return }
    hand.task.cancel()
  }

  /// What a step came to.
  private enum End {
    case read([Kept])
    case unread(Trouble)
    /// Nobody is signed in whose file it is.
    case nobodys
    case answer(Answer)
    /// `file` has the `bytes` from `from` on, for iOS to send.
    case cut(file: URL, bytes: Int64, from: Int64, token: String, ends: Date, server: String)
    case uncut(Trouble)
  }

  /// Takes a file one step on. It changes nothing by itself, as it may be void by the time it ends. One
  /// that became void is cancelled, and sends nothing more (`Line`).
  private func take(_ item: Item) async -> End {
    guard let step = item.step, let kept = item.kept else { return await read(item) }

    switch await keeper.pass(for: item.owner, goodFor: limits.tokenGoodFor) {
    case .nobody:
      return .nobodys
    case .away:
      return .answer(.away(wait: nil))
    case .token(let token, let ends, let server):
      switch step {
      case .start:
        inHand[item.id]?.isStarting = true
        return await ask(item, .start, token, server) { Requests.start(kept, at: $1, token: $0) }
      case .ask:
        return await ask(item, .progress, token, server) { Requests.ask(item.uploadId ?? "", at: $1, token: $0) }
      case .send(let from):
        return await cut(kept, from: from, token: token, ends: ends, at: server)
      }
    }
  }

  /// Takes in what a step came to, and has iOS send what was cut. No step does so by itself: this is the
  /// one place that turns away those that are void, because someone dropped the file, left, or came by
  /// another address meanwhile, or iOS told that the photo arrived.
  private func finish(_ item: Item, _ end: End, in turn: Int) {
    guard inHand[item.id]?.turn == turn else {
      // The server may have begun an upload by then that nobody wants.
      if self[item.id] == nil, case .answer(.at(_, let id?)) = end { giveUp(id, of: item.owner) }
      if case .cut(let file, _, _, _, _, _) = end { outbox.drop(rest: file) }
      return
    }
    inHand[item.id] = nil

    switch end {
    case .read(let files):
      wasRead(item, files)
    case .unread(let trouble):
      // A copy that is whole stays, to be tried again.
      if outbox.has(item.photo) { copies.insert(item.photo) } else { outbox.drop(item.photo) }
      change(item.id) { $0.fails(trouble) }
    case .nobodys:
      learns(.isNobodys)
    case .answer(let answer):
      change(item.id) { $0.hears(answer, at: clock.now) }
      if case .away = answer { learns(.isAway(until: self[item.id]?.waitsUntil)) } else { learns(.isReached) }
    case .cut(let file, let bytes, let from, let token, let ends, let server):
      var attempt = 0
      change(item.id) { attempt = $0.isSent(from: from, tokenEnds: ends) }
      sent[item.id] = nil
      tasks.upload(
        Requests.send(item.uploadId ?? "", from: from, at: server, token: token), file: file,
        bytes: bytes, as: .file(item.id, attempt: attempt))
    case .uncut(let trouble):
      change(item.id) { $0.fails(trouble) }
    }
  }

  private func read(_ item: Item) async -> End {
    let (outbox, photo, pick) = (outbox, item.photo, picks[item.photo])

    do {
      if !outbox.has(photo) {
        guard let pick else { return .unread(Trouble(.gone)) }
        try await pick.read(into: try outbox.begin(photo))
        try outbox.keep(photo)
      }

      let known = known(of: photo)
      let files = try await Task.detached { try outbox.files(of: photo, besides: known) }.value
      return files.isEmpty ? .unread(Trouble(.gone)) : .read(files)
    } catch {
      return .unread(Trouble(outbox.free > limits.spare / 2 ? .unread : .phone))
    }
  }

  private func wasRead(_ item: Item, _ files: [Kept]) {
    guard let index = items.firstIndex(where: { $0.id == item.id }) else { return }

    items[index].wasRead(files[0])
    var changed = [items[index]]

    // A Live Photo's clip comes right after its still.
    for (nth, file) in files.dropFirst().enumerated() {
      var part = Item(
        owner: item.owner, photo: item.photo, place: item.place + Double(nth + 1) / 16, name: file.name)
      part.wasRead(file)
      items.insert(part, at: index + nth + 1)
      changed.append(part)
    }
    picks[item.photo] = nil
    copies.remove(item.photo)
    write(changed)
    for each in changed where each.isOver { settle(each) }
  }

  private func ask(
    _ item: Item, _ asked: Asked, _ token: String, _ server: String, _ request: (String, String) -> URLRequest
  ) async -> End {
    var answer = Answer(await line.send(request(token, server)), to: asked)

    if case .unauthorized = answer {
      switch await keeper.pass(for: item.owner, refused: token) {
      case .token(let other, _, let server): answer = Answer(await line.send(request(other, server)), to: asked)
      case .away: answer = .away(wait: nil)
      case .nobody: return .nobodys
      }
    }

    if case .strange = answer, !(await isLarThere(at: server)) { answer = .away(wait: nil) }
    return .answer(answer)
  }

  private func cut(_ kept: Kept, from: Int64, token: String, ends: Date, at server: String) async -> End {
    let outbox = outbox

    do {
      let file = try await Task.detached { try outbox.rest(of: kept, from: from) }.value
      return .cut(file: file, bytes: kept.bytes - from, from: from, token: token, ends: ends, server: server)
    } catch {
      let isThere = FileManager.default.fileExists(atPath: outbox.folder.appendingPathComponent(kept.path).path)
      return .uncut(Trouble(isThere ? .phone : .gone))
    }
  }

  // MARK: what is written down

  private subscript(id: String) -> Item? { items.first { $0.id == id } }

  private func change(_ id: String, _ act: (inout Item) -> Void) {
    guard let index = items.firstIndex(where: { $0.id == id }) else { return }
    let before = items[index]

    act(&items[index])
    guard items[index] != before else { return }

    write([items[index]])
    if items[index].isOver { settle(items[index]) }
  }

  /// Does what the end of a file asks for.
  private func settle(_ item: Item) {
    sent[item.id] = nil
    letGo(of: item.id)
    guard let trouble = item.trouble else {
      if let kept = item.kept { outbox.drop(kept) }
      return
    }

    if !trouble.again { if let kept = item.kept { outbox.drop(kept) } else { picks[item.photo] = nil } }

    switch trouble.reason.meets {
    case .none: break
    case .larger: refuse(from: item.kept?.bytes ?? 0, trouble)
    case .all: refuse(from: 0, trouble)
    }
  }

  private func refuse(from bytes: Int64, _ trouble: Trouble) {
    if bytes < refusal?.from ?? .max { refusal = (bytes, trouble) }
  }

  /// A change that can't be written, as on a full phone, holds until the app is ended. Then the server
  /// is asked again. A queue that turns out to be damaged is begun anew with all there is.
  private func write(_ changed: [Item], removing gone: [String] = []) {
    do { try queue.write(changed, removing: gone) } catch {
      if (error as? Queue.Failed)?.isBroken == true { try? queue.begin(with: items) }
    }
  }

  private func remove(_ isGone: (Item) -> Bool) {
    let gone = items.filter(isGone)
    guard !gone.isEmpty else { return }

    items.removeAll(where: isGone)
    write([], removing: gone.map(\.id))

    let staying = Set(items.map(\.photo))
    for item in gone {
      sent[item.id] = nil
      // Nobody waits for it, however long the phone takes to hand it over.
      letGo(of: item.id)
      if !staying.contains(item.photo) {
        picks[item.photo] = nil
        outbox.drop(item.photo)
      }
    }
  }

  private func end(_ isGone: (Item) -> Bool) async {
    let gone = items.filter(isGone)
    let ids = Set(gone.map(\.id))

    remove { ids.contains($0.id) }
    await tasks.cancel { name in
      if case .file(let id, _) = name { return ids.contains(id) }
      return false
    }
    for item in gone { if !item.isInVault, let id = item.uploadId { giveUp(id, of: item.owner) } }
    goOn()
  }

  /// Has the server delete what it has of a file, as far as that can be done now. What it is not told
  /// of it deletes after a day.
  private func giveUp(_ uploadId: String, of owner: Owner) {
    let sleep = stayAwake()

    asides[uploadId] = Task { [turn] in
      for _ in 0..<5 {
        guard case .token(let token, _, let server) = await keeper.pass(for: owner, goodFor: 0) else { break }
        let reply = await line.send(Requests.giveUp(uploadId, at: server, token: token))
        guard case .busy = Answer(reply, to: .progress) else { break }
        await clock.sleep(until: clock.now + 1)
      }
      if turn == self.turn { asides[uploadId] = nil }
      sleep()
    }
  }

  // MARK: waiting

  /// What an answer says for all files, and not only for the one that asked.
  private enum Finding {
    case isReached
    case isAway(until: Date?)
    /// It was asked whether Lar is there, and it is not.
    case isStillAway
    /// Nobody is signed in whose files these are.
    case isNobodys
  }

  private func learns(_ finding: Finding) {
    switch finding {
    case .isReached:
      (isAway, vain, knocks) = (false, 0, 0)
      endWaits()
    case .isAway(let until): goesAway(until: until)
    case .isStillAway:
      vain += 1
      goesAway(until: clock.now + Item.wait(after: vain))
    case .isNobodys: isHeld = true
    }
  }

  /// Nobody answered, or it was not Lar. What did was no proxy in front of it either.
  private func goesAway(until next: Date?) {
    let next = next ?? clock.now + 1

    isAway = true
    asksAt = max(asksAt ?? next, next)
    for item in items where item.doubts > 0 && !item.isOver { change(item.id) { $0.doubts = 0 } }
  }

  /// While Lar is away one question asks for all that wait. It has no token in it, as whoever is at the
  /// address on another network would be told that each time.
  private func askWhetherAway(at now: Date) {
    guard isAway, !isHeld, !isAsking, asksAt ?? now <= now, let server, items.contains(where: { !$0.isOver })
    else { return }

    let sleep = stayAwake()
    isAsking = true

    asides["health"] = Task { [turn] in
      let isThere = await isLarThere(at: server)
      if turn == self.turn {
        isAsking = false
        learns(isThere ? .isReached : .isStillAway)
        goOn()
      }
      sleep()
    }
  }

  private func isLarThere(at server: String) async -> Bool {
    var request = Requests.health(at: server)
    // A wake has half a minute in all.
    request.timeoutInterval = 10
    return await line.send(request).isLarsHealth
  }

  /// Has what waited for the server go on now.
  private func endWaits() {
    asksAt = nil
    for item in items where item.aways > 0 && item.waitsUntil != nil { change(item.id) { $0.waitsUntil = nil } }
  }

  private func setTimer(at now: Date) {
    timer?.cancel()
    timer = nil
    let waits = items.lazy.filter { !$0.isOver }.compactMap(\.waitsUntil).min()
    guard !isHeld, let soonest = isAway ? asksAt : waits, soonest > now else { return }

    timer = Task {
      await clock.sleep(until: soonest)
      if !Task.isCancelled { self.goOn() }
    }
  }

  private func setKnock() {
    let isWaiting = !isHeld && items.contains { !$0.isOver && !$0.isWithSystem }

    if isWaiting, knock == nil, let server {
      let wait = min(limits.longestKnock, limits.knock * pow(2, Double(min(knocks, 10))))
      let name = TaskName.knock(UUID().uuidString)
      knock = name
      tasks.knock(Requests.health(at: server), notBefore: clock.now + wait, as: name)
    } else if !isWaiting, let name = knock {
      knock = nil
      Task { [tasks] in await tasks.cancel { $0 == name } }
    }
  }

  private func say() {
    let progress = progress
    guard session != lastTold?.session || progress != lastTold?.progress else { return }

    let told = telling(progress)
    lastTold = told
    toldAt = clock.now
    tell(told)
  }

  private var progress: Progress { Progress(items, sent: sent, isAway: isAway) }

  private func telling(_ progress: Progress) -> Told {
    tellings += 1
    return Told(session: session, nth: tellings, progress: progress)
  }
}
