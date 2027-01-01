import Foundation

/// What a task of iOS's is for, which its description says for as long as iOS has it.
enum TaskName: Hashable, LosslessStringConvertible {
  /// Task number `attempt` of a file.
  case file(String, attempt: Int)
  /// A request that wakes the app once somebody answers.
  case knock(String)

  var description: String {
    switch self {
    case .file(let id, let attempt): return "\(id)|\(attempt)"
    case .knock(let id): return "\(TaskName.knockMark)|\(id)"
    }
  }

  init?(_ text: String) {
    let parts = text.split(separator: "|")

    if parts.count == 2, parts[0] == TaskName.knockMark {
      self = .knock(String(parts[1]))
    } else if parts.count == 2, let attempt = Int(parts[1]) {
      self = .file(String(parts[0]), attempt: attempt)
    } else {
      return nil
    }
  }

  private static let knockMark = "knock"
}

/// The requests iOS sends for the app, also while it is not running.
protocol Tasks: Sendable {
  /// Those that iOS still has. One that ended while nobody listened is not among them.
  func live() async -> Set<TaskName>
  func upload(_ request: URLRequest, file: URL, bytes: Int64, as name: TaskName)
  func knock(_ request: URLRequest, notBefore: Date, as name: TaskName)
  /// Ends those that `isGone` says are not wanted.
  func cancel(_ isGone: @escaping @Sendable (TaskName) -> Bool) async
}

/// What the tasks tell.
protocol TaskListener: AnyObject, Sendable {
  func task(_ name: TaskName, ended reply: Reply)
  func task(_ name: TaskName, sent bytes: Int64)
  /// iOS has told all that happened while the app was not running.
  func toldAll()
}

/// The tasks in a `URLSession` of iOS's that outlives the app.
final class SystemTasks: NSObject, Tasks, URLSessionDataDelegate, URLSessionDownloadDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var bodies: [Int: Data] = [:]
  private weak var listener: TaskListener?
  private var session: URLSession!

  /// Starts to listen at once, so what iOS has to tell reaches `listener`.
  init(_ configuration: URLSessionConfiguration, listener: TaskListener) {
    self.listener = listener
    super.init()

    configuration.sessionSendsLaunchEvents = true
    configuration.isDiscretionary = false
    configuration.httpMaximumConnectionsPerHost = 3
    configuration.urlCache = nil
    configuration.httpShouldSetCookies = false
    session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
  }

  func live() async -> Set<TaskName> {
    Set(await session.allTasks.filter { $0.state == .running || $0.state == .suspended }.compactMap(nameOf))
  }

  func upload(_ request: URLRequest, file: URL, bytes: Int64, as name: TaskName) {
    let task = session.uploadTask(with: request, fromFile: file)
    task.countOfBytesClientExpectsToSend = bytes
    begin(task, as: name)
  }

  func knock(_ request: URLRequest, notBefore: Date, as name: TaskName) {
    let task = session.downloadTask(with: request)
    task.earliestBeginDate = notBefore
    begin(task, as: name)
  }

  func cancel(_ isGone: @escaping @Sendable (TaskName) -> Bool) async {
    for task in await session.allTasks where nameOf(task).map(isGone) ?? true { task.cancel() }
  }

  private func begin(_ task: URLSessionTask, as name: TaskName) {
    task.taskDescription = name.description
    task.resume()
  }

  private func nameOf(_ task: URLSessionTask) -> TaskName? { task.taskDescription.flatMap { TaskName($0) } }

  // MARK: what iOS tells

  func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    lock.withLock {
      let body = bodies[dataTask.taskIdentifier] ?? Data()
      bodies[dataTask.taskIdentifier] = body + data.prefix(Reply.longest - body.count)
    }
  }

  func urlSession(_: URLSession, downloadTask task: URLSessionDownloadTask, didFinishDownloadingTo file: URL) {
    // iOS deletes its file when this returns.
    guard let file = try? FileHandle(forReadingFrom: file) else { return }
    let body = try? file.read(upToCount: Reply.longest)
    try? file.close()
    lock.withLock { bodies[task.taskIdentifier] = body }
  }

  func urlSession(
    _: URLSession, task: URLSessionTask, didSendBodyData _: Int64, totalBytesSent sent: Int64,
    totalBytesExpectedToSend _: Int64
  ) {
    if let name = nameOf(task) { listener?.task(name, sent: sent) }
  }

  func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let body = lock.withLock { bodies.removeValue(forKey: task.taskIdentifier) }
    guard let name = nameOf(task) else { return }

    let reply = Reply(task.response, body ?? Data())
    // A refusal counts also when the connection broke after it.
    listener?.task(name, ended: error == nil || reply.status >= 400 ? reply : .none)
  }

  func urlSessionDidFinishEvents(forBackgroundURLSession _: URLSession) { listener?.toldAll() }
}

/// Short requests that the app waits for.
final class QuickLine: Line, @unchecked Sendable {
  private let session: URLSession

  init(_ configuration: URLSessionConfiguration = .ephemeral) {
    configuration.urlCache = nil
    configuration.httpShouldSetCookies = false
    session = URLSession(configuration: configuration)
  }

  func send(_ request: URLRequest) async -> Reply {
    guard let (bytes, response) = try? await session.bytes(for: request) else { return .none }
    defer { bytes.task.cancel() }

    var body = Data()
    do { for try await byte in bytes.prefix(Reply.longest) { body.append(byte) } } catch { return .none }
    return Reply(response, body)
  }
}

extension Reply {
  /// No more than this is read of an answer. Lar's own are far shorter, and anyone may be at its
  /// address on another network.
  static let longest = 1 << 16
  /// No answer makes the sender wait longer than this, as it may come from anyone too.
  static let longestWait: TimeInterval = 600

  init(_ response: URLResponse?, _ body: Data) {
    guard let response = response as? HTTPURLResponse else { return }

    status = response.statusCode
    self.body = body
    retryAfter = response.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init)
      .flatMap { $0.isFinite && $0 >= 0 ? min($0, Reply.longestWait) : nil }
  }
}
