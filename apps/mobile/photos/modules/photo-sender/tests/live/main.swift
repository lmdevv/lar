import Foundation

// Sends a folder's files to a real server with the real engine, for a check by hand from a Mac without
// a phone. Everything but iOS is as in the app: the queue, the outbox, the requests, the renewals, and
// `URLSession`. The session here is a usual one, which ends with the program as a background one would not.
//
//   live <state folder> sign-in <server> <convex url> < tokens.json
//   live <state folder> add <file>...        picks files; two with one name are a Live Photo
//   live <state folder> go                   goes on with what is there, until nothing is left

/// The session in a file, as a program has no keychain of its own.
struct FileVault: SessionVault {
  let file: URL

  func read() throws -> SessionRecord? {
    guard FileManager.default.fileExists(atPath: file.path) else { return nil }
    return try JSONDecoder().decode(SessionRecord.self, from: Data(contentsOf: file))
  }

  func write(_ record: SessionRecord) throws { try JSONEncoder().encode(record).write(to: file, options: .atomic) }
  func clear() throws { try FileManager.default.removeItem(at: file) }
}

struct FilePick: Pick {
  let files: [URL]
  var name: String { files[0].lastPathComponent }

  func read(into folder: URL) async throws {
    for file in files {
      try FileManager.default.copyItem(at: file, to: folder.appendingPathComponent(file.lastPathComponent))
    }
  }
}

/// Waits itself before a knock, as only a background session does.
struct PatientTasks: Tasks {
  let tasks: SystemTasks

  func live() async -> Set<TaskName> { await tasks.live() }
  func upload(_ request: URLRequest, file: URL, bytes: Int64, as name: TaskName) {
    tasks.upload(request, file: file, bytes: bytes, as: name)
  }
  func knock(_ request: URLRequest, notBefore: Date, as name: TaskName) {
    Task {
      await SystemClock().sleep(until: notBefore)
      tasks.knock(request, notBefore: notBefore, as: name)
    }
  }
  func cancel(_ isGone: @escaping @Sendable (TaskName) -> Bool) async { await tasks.cancel(isGone) }
}

final class Relay: TaskListener {
  enum Event: Sendable { case ended(TaskName, Reply), sent(TaskName, Int64) }

  let (events, more) = AsyncStream<Event>.makeStream()

  func task(_ name: TaskName, ended reply: Reply) { more.yield(.ended(name, reply)) }
  func task(_ name: TaskName, sent bytes: Int64) { more.yield(.sent(name, bytes)) }
  func toldAll() {}
}

setvbuf(stdout, nil, _IOLBF, 0)
let words = Array(CommandLine.arguments.dropFirst())
guard words.count >= 2 else { fatalError("live <state folder> <sign-in | add | go>") }

let state = URL(fileURLWithPath: words[0])
try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)

let line = QuickLine()
let keeper = SessionKeeper(vault: FileVault(file: state.appendingPathComponent("session.json")), line: line)
let relay = Relay()
var limits = Limits()
// A wake takes iOS a minute at the least. Nobody waits for that here.
limits.knock = 2

let sender = Sender(
  keeper: keeper, line: line, tasks: PatientTasks(tasks: SystemTasks(.default, listener: relay)),
  queue: try Queue(at: state.appendingPathComponent("queue.sqlite")),
  outbox: try Outbox(at: state.appendingPathComponent("outbox")), limits: limits,
  tell: { told in
    let progress = told.progress
    let counts = "\(progress.uploaded) uploaded, \(progress.had) had, \(progress.restored) restored, \(progress.failed) failed"
    print(
      "\(Int(progress.share * 100))% of \(progress.total): \(counts)\(progress.away ? ", away" : "")"
        + progress.failures.map { ", \($0.name) \($0.reason?.rawValue ?? "")" }.joined())
  })

let following = Task {
  for await event in relay.events {
    switch event {
    case .ended(let name, let reply):
      print("task \(name) ended: \(reply.status)")
      await sender.taskEnded(name, reply)
    case .sent(let name, let bytes): await sender.taskSent(name, bytes)
    }
  }
}

switch words[1] {
case "sign-in":
  let tokens = try JSONDecoder().decode(Tokens.self, from: FileHandle.standardInput.readDataToEndOfFile())
  await sender.letGo()
  try await keeper.save(tokens, server: words[2], convexUrl: words[3])
  let claims = Claims(tokens.token)!
  await sender.handTo(Owner(core: words[3], userId: claims.userId), at: words[2], in: claims.sessionId)
  await sender.resume()
case "add":
  let files = words.dropFirst(2).map { URL(fileURLWithPath: $0) }
  let photos = Dictionary(grouping: files) { $0.deletingPathExtension().lastPathComponent }
  _ = try await sender.add { photos.sorted { $0.key < $1.key }.map { FilePick(files: $0.value) } }
  fallthrough
default:
  await sender.resume()
  while await sender.told().progress.going { try await Task.sleep(nanoseconds: 200_000_000) }
}

let end = await sender.told().progress
print("end: \(end.total) photos, \(end.uploaded) uploaded, \(end.had) had, \(end.restored) restored, \(end.failed) failed")
