import ExpoModulesCore
import UIKit

/// A view that hears a few keys of a connected keyboard while it is on the screen.
public final class KeyPressesModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KeyPresses")

    View(KeyPressesView.self) {
      /// Whether it listens. It stops for a text field or a sheet over it.
      Prop("isActive") { (view: KeyPressesView, isActive: Bool) in
        view.isActive = isActive
      }

      /// Which keys it hears, by name. iPadOS lists no others.
      Prop("keys") { (view: KeyPressesView, keys: [String]) in
        view.heard = keys
      }

      Events("onKey")
    }
  }
}

/// The keys by the name JavaScript hears them by, with what iPadOS lists them as while the command
/// key is held.
private let keys: [(input: String, name: String, title: String)] = [
  (UIKeyCommand.inputLeftArrow, "left", "Previous photo"),
  (UIKeyCommand.inputRightArrow, "right", "Next photo"),
  (UIKeyCommand.inputEscape, "escape", "Close"),
  (" ", "space", "Play"),
]

final class KeyPressesView: ExpoView {
  let onKey = EventDispatcher()

  var isActive = false {
    didSet { listen() }
  }

  var heard: [String] = []

  override var canBecomeFirstResponder: Bool {
    isActive
  }

  override var keyCommands: [UIKeyCommand]? {
    guard isActive else {
      return nil
    }

    return keys.filter { heard.contains($0.name) }.map { key in
      let command = UIKeyCommand(
        title: key.title,
        action: #selector(pressed(_:)),
        input: key.input
      )

      // The arrows would move the focus between buttons first.
      command.wantsPriorityOverSystemBehavior = true

      return command
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    listen()
  }

  private func listen() {
    if isActive && window != nil {
      becomeFirstResponder()
    } else if isFirstResponder {
      resignFirstResponder()
    }
  }

  @objc private func pressed(_ command: UIKeyCommand) {
    guard let key = keys.first(where: { $0.input == command.input }) else {
      return
    }

    onKey(["key": key.name])
  }
}
