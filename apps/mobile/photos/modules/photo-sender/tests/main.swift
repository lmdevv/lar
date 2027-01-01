import Foundation

// Runs all groups of tests, or those named.
let groups: [(String, () async -> Void)] = [
  ("rules", ruleTests), ("keeper", keeperTests), ("sender", senderTests), ("queue", queueTests),
  ("networks", networkTests), ("station", stationTests), ("system", systemTests), ("kills", killTests),
  ("histories", historyTests), ("endings", endingTests),
]
// What was said is not lost when something ends the tests.
setvbuf(stdout, nil, _IOLBF, 0)
let named = CommandLine.arguments.dropFirst()

for (name, run) in groups where named.isEmpty || named.contains(name) { await run() }
harness.finish()
