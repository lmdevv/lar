import ExpoModulesCore
import ExpoVideo

/// Has expo-video load the server's photo files through `FilmLoader`, and tells JavaScript when one
/// can't go on, since only that gets a new pass and loads a film anew.
public final class FilmLoaderModule: Module {
  private let films = OpenFilms<FilmLoader>()

  public func definition() -> ModuleDefinition {
    Name("FilmLoader")

    Events(FilmNews.allCases.map(\.rawValue))

    OnCreate { [weak self, films] in
      let transport = FilmTransport(films: films) { film, news, turn in
        self?.sendEvent(news.rawValue, ["film": film, "turn": turn])
      }

      VideoAssetTransportRegistry.registerProvider(transport)
    }

    /// Opens the film at `address`, and answers the address to play it at.
    Function("open") { (address: URL) in
      self.films.open(address)
    }

    /// Loads what is left of a film from `address`, its `turn`th one after the first.
    Function("goOn") { (film: String, address: URL, turn: Int) in
      for loader in self.films.move(film, to: .init(address: address, turn: turn)) {
        loader.goOn(at: address, turn: turn)
      }
    }

    /// Forgets a film that is not to be played again.
    Function("close") { (film: String) in
      self.films.close(film)
    }
  }
}
