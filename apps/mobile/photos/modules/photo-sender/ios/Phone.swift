import Foundation
import UIKit

/// The sender as this phone runs it: one for the life of the app, over iOS's background session, the
/// keychain, and a folder that no backup takes.
final class Phone: @unchecked Sendable {
  static let shared = Phone()
  static let sessionName = "dev.lmdevv.lar.photos.sender"

  let vault = KeychainVault()
  let keeper: SessionKeeper
  let station: Station
  let telling = Telling()
  private let heard: Heard
  private let lock = NSLock()
  private var whenTold: [@Sendable () -> Void] = []

  private init() {
    let line = QuickLine()
    heard = Heard()
    let tasks = SystemTasks(.background(withIdentifier: Phone.sessionName), listener: heard)
    keeper = SessionKeeper(vault: vault, line: line, stayAwake: Awake.phone.stay)
    station = Station(
      keeper: keeper, folder: .applicationSupportDirectory.appendingPathComponent("photo-sender", isDirectory: true),
      tasks: tasks
    ) { [keeper, telling] queue, outbox in
      Sender(
        keeper: keeper, line: line, tasks: tasks, queue: queue, outbox: outbox, stayAwake: Awake.phone.stay,
        tell: { telling.tell($0) })
    }

    Task { [heard] in
      // One at a time and in their order, as "all is told" must come last.
      for await event in heard.events { await self.hear(event) }
    }
  }

  func goOn() {
    Task { try? await station.sender().resume() }
  }

  /// iOS started or woke the app to tell it of the tasks, and wants to hear that it took that in. It gives
  /// half a minute, so it hears in time also if the last of it does not come or the files don't open.
  @MainActor func isWoken(until done: @escaping () -> Void) {
    let wake = Wake(done)
    Awake.phone.renew()
    // The steps that go on ask for their time on the same queue, and before this.
    lock.withLock { whenTold.append { DispatchQueue.main.async { wake.ends() } } }
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { wake.ends() }
    goOn()
  }

  private func hear(_ event: Heard.Event) async {
    let sender = try? station.sender()

    switch event {
    case .ended(let name, let reply): await sender?.taskEnded(name, reply)
    case .sent(let name, let bytes): await sender?.taskSent(name, bytes)
    case .toldAll:
      let all = lock.withLock {
        let all = whenTold
        whenTold = []
        return all
      }
      for done in all { if let sender { await sender.afterwards(done) } else { done() } }
    }
  }
}

/// A wake by iOS, which hears once that it is over.
@MainActor private final class Wake {
  private var done: (() -> Void)?

  init(_ done: @escaping () -> Void) { self.done = done }

  func ends() {
    done?()
    done = nil
  }
}

/// What iOS tells of the tasks, in its order.
final class Heard: TaskListener {
  enum Event: Sendable {
    case ended(TaskName, Reply), sent(TaskName, Int64), toldAll
  }

  let events: AsyncStream<Event>
  private let more: AsyncStream<Event>.Continuation

  init() { (events, more) = AsyncStream.makeStream() }

  func task(_ name: TaskName, ended reply: Reply) { more.yield(.ended(name, reply)) }
  func task(_ name: TaskName, sent bytes: Int64) { more.yield(.sent(name, bytes)) }
  func toldAll() { more.yield(.toldAll) }
}

/// Tells the app's JavaScript how it goes, a few times a second at most. The last word always comes.
final class Telling: @unchecked Sendable {
  private let lock = NSLock()
  private var latest: Told?
  private var isWaiting = false
  private var listener: (@Sendable (Told) -> Void)?

  func listen(_ listener: (@Sendable (Told) -> Void)?) { lock.withLock { self.listener = listener } }

  func tell(_ told: Told) {
    let isFirst = lock.withLock {
      latest = told
      defer { isWaiting = true }
      return !isWaiting
    }
    guard isFirst else { return }

    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
      let (told, listener) = lock.withLock {
        isWaiting = false
        return (latest, self.listener)
      }
      if let told { listener?(told) }
    }
  }
}

extension Awake {
  nonisolated static let phone = Awake(
    ask: { end in
      // iOS calls this on the main thread.
      let id = UIApplication.shared.beginBackgroundTask { MainActor.assumeIsolated(end) }
      return id == .invalid ? nil : id.rawValue
    },
    giveBack: { UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: $0)) })
}
