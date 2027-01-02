import Foundation
import SQLite3

/// The files on their way, on disk. Every change is one transaction, so a kill leaves the files as
/// they were before it or after it.
final class Queue {
  struct Failed: Error {
    let code: Int32
    let message: String

    /// Whether the database itself is damaged, and not only out of reach.
    var isBroken: Bool { [SQLITE_NOTADB, SQLITE_CORRUPT].contains(code) }
  }

  private let url: URL
  private var database: OpaquePointer?

  /// Opens the queue at `url`. One that is broken is begun anew. One that only can't be opened now, as
  /// before the phone is unlocked, is left alone.
  init(at url: URL) throws {
    self.url = url
    do { try open() } catch let failure as Failed where failure.isBroken {
      delete()
      try open()
    }
  }

  deinit { sqlite3_close_v2(database) }

  /// The files that are written down, and whether those are all. They are not when the queue is new,
  /// is damaged, or has some of another release that this one can't read. Then the outbox may have
  /// copies that nothing here names, and `begin` is next. Fails when it can't be read now.
  func load() throws -> (items: [Item], isWhole: Bool) {
    var items: [Item] = []
    var isWhole = false

    do {
      try run("PRAGMA user_version") { isWhole = sqlite3_column_int($0, 0) == Queue.isBegun }
      try run("SELECT body FROM item ORDER BY place, rowid") { row in
        let body = sqlite3_column_blob(row, 0).map { Data(bytes: $0, count: Int(sqlite3_column_bytes(row, 0))) }

        if let item = body.flatMap({ try? JSONDecoder().decode(Item.self, from: $0) }) {
          items.append(item)
        } else {
          isWhole = false
        }
      }
    } catch let failure as Failed where failure.isBroken { isWhole = false }

    return (items, isWhole)
  }

  /// Begins anew, in a new database, with `items` and nothing else.
  func begin(with items: [Item]) throws {
    delete()
    try open()
    try write(items, alsoRun: "PRAGMA user_version = \(Queue.isBegun)")
  }

  /// Writes what changed. What damage it meets leaves the database to `begin`.
  func write(_ changed: [Item], removing gone: [String] = [], alsoRun sql: String? = nil) throws {
    guard !changed.isEmpty || !gone.isEmpty || sql != nil else { return }

    try run("BEGIN IMMEDIATE")
    do {
      for item in changed {
        try run(
          """
          INSERT INTO item (id, place, body) VALUES (?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET place = excluded.place, body = excluded.body
          """, [.text(item.id), .real(item.place), .blob(try JSONEncoder().encode(item))])
      }
      for id in gone { try run("DELETE FROM item WHERE id = ?", [.text(id)]) }
      if let sql { try run(sql) }
      try run("COMMIT")
    } catch {
      try? run("ROLLBACK")
      throw error
    }
  }

  private enum Value {
    case text(String), real(Double), blob(Data)
  }

  /// The version of a database that was told what there is. A new one has 0.
  private static let isBegun: Int32 = 1

  private func delete() {
    sqlite3_close_v2(database)
    database = nil
    for suffix in ["", "-journal", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: url.path + suffix) }
  }

  private func open() throws {
    guard sqlite3_open(url.path, &database) == SQLITE_OK else { throw failed() }
    try run("PRAGMA synchronous = FULL")
    // Else the names of photos stay in the file, also once the person signed out.
    try run("PRAGMA secure_delete = ON")
    try run("CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, place REAL NOT NULL, body BLOB NOT NULL)")
  }

  private func run(_ sql: String, _ values: [Value] = [], row: (OpaquePointer?) -> Void = { _ in }) throws {
    /// Has SQLite copy a value, which is gone once the call returns.
    let copied = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    var statement: OpaquePointer?
    defer { sqlite3_finalize(statement) }

    guard sqlite3_prepare_v2(database, sql, -1, &statement, nil) == SQLITE_OK else { throw failed() }

    for (index, value) in values.enumerated() {
      let place = Int32(index + 1)

      switch value {
      case .text(let text): sqlite3_bind_text(statement, place, text, -1, copied)
      case .real(let number): sqlite3_bind_double(statement, place, number)
      case .blob(let data):
        _ = data.withUnsafeBytes { sqlite3_bind_blob(statement, place, $0.baseAddress, Int32(data.count), copied) }
      }
    }

    while true {
      switch sqlite3_step(statement) {
      case SQLITE_ROW: row(statement)
      case SQLITE_DONE: return
      default: throw failed()
      }
    }
  }

  private func failed() -> Failed {
    Failed(code: sqlite3_errcode(database), message: String(cString: sqlite3_errmsg(database)))
  }
}
