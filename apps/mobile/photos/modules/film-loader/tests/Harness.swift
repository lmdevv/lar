import Foundation

/// Runs tests, and says at the end what failed.
final class Harness {
  private var ran = 0
  private var failures = 0

  func test(_ name: String, _ body: () -> Void) {
    let before = failures

    ran += 1
    body()
    print(failures == before ? "ok   \(name)" : "FAIL \(name)")
  }

  func expect(_ isSo: Bool, _ what: @autoclosure () -> String, line: Int) {
    guard !isSo else { return }

    failures += 1
    print("     line \(line): \(what())")
  }

  func finish() -> Never {
    print("\(ran) tests, \(failures) failures")
    exit(failures == 0 && ran > 0 ? 0 : 1)
  }
}

let harness = Harness()

func test(_ name: String, _ body: () -> Void) { harness.test(name, body) }

func expect(_ isSo: Bool, _ what: @autoclosure () -> String = "", line: Int = #line) {
  harness.expect(isSo, what(), line: line)
}

func equal<A: Equatable>(_ got: A, _ wanted: A, _ what: String = "", line: Int = #line) {
  harness.expect(got == wanted, "\(what) got \(got), wanted \(wanted)", line: line)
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
