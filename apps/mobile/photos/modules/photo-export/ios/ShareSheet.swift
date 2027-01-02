import UIKit

/// The share sheet, one at a time.
@MainActor
final class ShareSheet {
  /// How often, and how far apart, it looks whether the screen is free of what comes or goes over it.
  private static let looks = 20

  private static let apart: UInt64 = 100_000_000

  private weak var sheet: UIActivityViewController?
  private weak var ending: Ending?
  /// Goes up as it is closed, which also ends one that is not open yet.
  private var closed = 0

  nonisolated init() {}

  /// Opens the sheet with files, and returns once it is closed, or sure not to come: the files are
  /// needed until then. One whose screen goes as it comes is opened over the next one.
  ///
  /// - Parameter top: The screen over all others.
  /// - Throws: When iOS does not show it.
  func share(_ files: [URL], over top: () -> UIViewController?) async throws {
    let closed = closed

    try await untilShown {
      guard closed == self.closed else { return }

      guard let screen = try await free(top) else { return }

      try await withCheckedThrowingContinuation { (next: CheckedContinuation<Void, Error>) in
        open(files, over: screen, Ending { next.resume(with: $0) })
      }
    }
  }

  /// Takes the sheet away, with all that is open over it.
  func close() {
    closed += 1
    sheet?.presentingViewController?.dismiss(animated: false)
    ending?.end()
  }

  /// The top screen once it can show a sheet: iOS ignores one while another comes or goes. Nil when
  /// the sheet was closed meanwhile.
  private func free(_ top: () -> UIViewController?) async throws -> UIViewController? {
    let closed = closed

    for _ in 0..<Self.looks where closed == self.closed {
      if let screen = top(), screen.view.window != nil, screen.presentedViewController == nil,
        !screen.isBeingPresented, !screen.isBeingDismissed
      {
        return screen
      }

      try await Task.sleep(nanoseconds: Self.apart)
    }

    guard closed == self.closed else { return nil }

    throw NotShown()
  }

  private func open(_ files: [URL], over screen: UIViewController, _ ending: Ending) {
    let sheet = UIActivityViewController(activityItems: files, applicationActivities: nil)

    sheet.completionWithItemsHandler = { _, _, _, _ in ending.end() }

    // An iPad shows it as a popover, which comes from the button and follows it when the iPad turns.
    if let popover = sheet.popoverPresentationController {
      let button = screen.view.window?.descendant(identifiedBy: "share-photo")
      let source: UIView = button ?? screen.view

      popover.sourceView = source
      popover.sourceRect = source.bounds
    }

    self.sheet = sheet
    self.ending = ending
    screen.present(sheet, animated: true) { [weak sheet] in
      if !ending.show() { sheet?.presentingViewController?.dismiss(animated: true) }
    }

    watch(sheet, over: screen, ending)
  }

  /// Ends the wait for a sheet that does not come. It holds nothing, as the sheet has to go by itself
  /// when iOS lets go of it.
  private func watch(_ sheet: UIViewController, over screen: UIViewController, _ ending: Ending) {
    let start = ProcessInfo.processInfo.systemUptime

    Task { [weak sheet, weak screen, weak ending] in
      while ending?.isAwaited == true {
        let waited = ProcessInfo.processInfo.systemUptime - start
        let isComing = sheet?.presentingViewController != nil

        switch Awaited.after(waited, isComing: isComing, hasScreen: screen?.view.window != nil) {
        case .wait: break
        case .end: ending?.end(.failure(NotShown()))
        case .giveUp: ending?.end(.failure(NeverCame()))
        }

        try? await Task.sleep(nanoseconds: Self.apart)
      }
    }
  }
}

extension UIView {
  /// The first view in this one with an identifier, which is a React Native view's `testID`.
  fileprivate func descendant(identifiedBy identifier: String) -> UIView? {
    for view in subviews {
      if view.accessibilityIdentifier == identifier { return view }

      if let found = view.descendant(identifiedBy: identifier) { return found }
    }

    return nil
  }
}
