import Foundation

/// Where the app signs in and out, and where its one sender is. The sender needs its files, which a
/// phone without room can't make and one that was not unlocked can't open. Signing in and out needs
/// neither: whose files these are is looked at whenever the sender opens, before it sends any.
final class Station: @unchecked Sendable {
  let keeper: SessionKeeper
  private let folder: URL
  private let tasks: Tasks
  private let make: @Sendable (Queue, Outbox) -> Sender
  private let lock = NSLock()
  private var opened: Sender?

  /// - Parameter folder: Where the sender has its files, and nothing else is.
  init(keeper: SessionKeeper, folder: URL, tasks: Tasks, make: @escaping @Sendable (Queue, Outbox) -> Sender) {
    self.keeper = keeper
    self.folder = folder
    self.tasks = tasks
    self.make = make
  }

  /// The sender; fails while its files can't be opened.
  func sender() throws -> Sender { try lock.withLock(open) }

  private func open() throws -> Sender {
    if let opened { return opened }

    deleteWhatIsAside()
    let outbox = try Outbox(at: folder.appendingPathComponent("outbox", isDirectory: true))
    let sender = make(try Queue(at: folder.appendingPathComponent("queue.sqlite")), outbox)
    opened = sender
    return sender
  }

  /// Keeps a new sign-in, and goes on with what its person picked before. What someone else picked goes.
  func signIn(_ tokens: Tokens, server: String, convexUrl: String) async throws {
    guard let claims = Claims(tokens.token) else { throw SessionUnreadable() }

    // Nothing goes on until the new session is written down.
    await stop()
    try await keeper.save(tokens, server: server, convexUrl: convexUrl)
    try? await sender().handTo(
      Owner(core: convexUrl, userId: claims.userId), at: normal(server), in: claims.sessionId)
  }

  /// Lets go of the session. Nothing more is sent, and what was picked waits for its person.
  func letGo() async throws {
    let gone: Result<Void, Error>
    do { gone = .success(try await keeper.letGo()) } catch { gone = .failure(error) }

    await stop()
    try gone.get()
  }

  /// Forgets the session, and all that was picked.
  func forget() async throws {
    // The session first: without it nothing is sent, whatever fails after.
    let forgotten: Result<Void, Error>
    do { forgotten = .success(try await keeper.forget()) } catch { forgotten = .failure(error) }

    await stop()
    setAsideWhatIsShut()
    try? await sender().handTo(nil, at: nil, in: nil)
    try forgotten.get()
  }

  /// Gives files that can't be opened another name, which takes no room and outlasts the app, so they
  /// are nobody's from now on. What can't be deleted yet goes before files are next opened.
  private func setAsideWhatIsShut() {
    lock.withLock {
      guard (try? open()) == nil else { return }
      let aside = folder.appendingPathExtension("\(Station.asideMark)-\(UUID().uuidString)")
      try? FileManager.default.moveItem(at: folder, to: aside)
      deleteWhatIsAside()
    }
  }

  private func deleteWhatIsAside() {
    let parent = folder.deletingLastPathComponent()
    let mark = "\(folder.lastPathComponent).\(Station.asideMark)-"

    for name in (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? [] where name.hasPrefix(mark) {
      try? FileManager.default.removeItem(at: parent.appendingPathComponent(name))
    }
  }

  private static let asideMark = "gone"

  /// Has nothing more sent. While the files can't be opened nobody knows whose the tasks are, so all end,
  /// and the files are asked about once they open.
  private func stop() async {
    if let sender = try? sender() { await sender.letGo() } else { await tasks.cancel { _ in true } }
  }
}
