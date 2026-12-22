import ExpoModulesCore
import Foundation

public final class StationArtworkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("StationArtwork")

    AsyncFunction("dataURL") { (url: URL) -> String in
      try StationArtwork.dataURL(for: url)
    }
  }
}
