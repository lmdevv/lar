import Foundation

/// Runs tests, and says at the end what failed.
final class Harness: @unchecked Sendable {
  private let lock = NSLock()
  private var ran = 0
  private var failures: [String] = []

  func test(_ name: String, _ body: () async throws -> Void) async {
    let before = failures.count
    ran += 1
    do { try await body() } catch { failures.append("\(name): threw \(error)") }
    print(failures.count == before ? "ok   \(name)" : "FAIL \(name)")
  }

  func expect(_ isSo: Bool, _ what: @autoclosure () -> String, file: String = #fileID, line: Int = #line) {
    guard !isSo else { return }

    let failure = "\(file):\(line): \(what())"
    lock.withLock { failures.append(failure) }
    print("     \(failure)")
  }

  func equal<A: Equatable>(_ got: A, _ wanted: A, _ what: String = "", file: String = #fileID, line: Int = #line) {
    expect(got == wanted, "\(what) got \(got), wanted \(wanted)", file: file, line: line)
  }

  func finish() -> Never {
    print("\(ran) tests, \(failures.count) failures")
    exit(failures.isEmpty && ran > 0 ? 0 : 1)
  }
}

let harness = Harness()

func test(_ name: String, _ body: () async throws -> Void) async { await harness.test(name, body) }

func expect(_ isSo: Bool, _ what: @autoclosure () -> String = "", file: String = #fileID, line: Int = #line) {
  harness.expect(isSo, what(), file: file, line: line)
}

func equal<A: Equatable>(_ got: A, _ wanted: A, _ what: String = "", file: String = #fileID, line: Int = #line) {
  harness.equal(got, wanted, what, file: file, line: line)
}

/// A generator whose numbers a seed decides.
struct Seeded: RandomNumberGenerator {
  private var state: UInt64

  init(_ seed: UInt64) { state = seed &* 0x9E37_79B9_7F4A_7C15 | 1 }

  mutating func next() -> UInt64 {
    state ^= state << 13
    state ^= state >> 7
    state ^= state << 17
    return state
  }
}
