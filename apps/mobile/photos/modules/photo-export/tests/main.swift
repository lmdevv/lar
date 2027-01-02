import Foundation

/// How each sheet ended, in the order it was heard.
var heard: [Bool] = []

func ending() -> Ending {
  heard = []

  return Ending { how in
    if case .success = how { heard.append(true) } else { heard.append(false) }
  }
}

func expect(_ wanted: [Bool], _ name: String) {
  print(heard == wanted ? "ok   \(name)" : "FAIL \(name): \(heard)")

  if heard != wanted { exit(1) }
}

func expect(_ isSo: Bool, _ name: String) {
  print(isSo ? "ok   \(name)" : "FAIL \(name)")

  if !isSo { exit(1) }
}

do {
  let sheet = ending()

  sheet.end()
  sheet.end(.failure(NotShown()))
  expect([true], "a sheet ends once, as it ended first")
}

expect([true], "and no more as it is let go of")

do { _ = ending() }

expect([false], "a sheet that was never shown says so as iOS lets go of it")

do { expect(ending().show(), "a sheet may stay that was waited for") }

expect([true], "one that leaves with its screen has ended")

do {
  let sheet = ending()

  expect(sheet.isAwaited, "a sheet is awaited until it is on the screen")
  _ = sheet.show()
  expect(!sheet.isAwaited, "and no more then")
}

do {
  let sheet = ending()

  sheet.end(.failure(NeverCame()))
  expect(!sheet.show(), "a late sheet may not stay, as its files are gone")
  expect(!sheet.isAwaited, "nor is it waited for")
}

expect([false], "and it ended once")

do {
  let long = Awaited.patience
  let after = Awaited.after

  expect(after(long * 9, true, true) == .wait, "a sheet that iOS has begun with is waited for")
  expect(after(long * 9, true, false) == .wait, "also as its screen goes under it")
  expect(after(10, false, true) == .wait, "a first sheet takes some seconds")
  expect(after(long - 1, false, true) == .wait, "a slow sheet is no failed one")
  expect(after(0, false, false) == .end, "a sheet has nowhere to come to once its screen is gone")
  expect(after(long, false, true) == .giveUp, "nobody waits without end")
}

/// Asks for a sheet that fails each time as listed, and then is shown. Answers how often it was
/// asked for, and whether it was shown.
func ask(_ failures: [Error]) async -> (asked: Int, isShown: Bool) {
  var asked = 0

  do {
    try await untilShown {
      asked += 1

      if asked <= failures.count { throw failures[asked - 1] }
    }
  } catch { return (asked, false) }

  return (asked, true)
}

do {
  let gone = NotShown()
  let first = await ask([])
  let again = await ask([gone, gone])
  let never = await ask([gone, gone, gone, gone])
  let late = await ask([NeverCame()])

  expect(first == (1, true), "a sheet that is shown is asked for once")
  expect(again == (3, true), "one that goes with its screen is opened over the next")
  expect(never == (3, false), "but not without end")
  expect(late == (1, false), "one that never came is not asked for again")
}
