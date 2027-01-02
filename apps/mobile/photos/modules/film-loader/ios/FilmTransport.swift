import AVFoundation
import ExpoVideo

/// What has expo-video load the films JavaScript opened through a `FilmLoader`.
final class FilmTransport: VideoAssetTransportProvider {
  let identifier = "lar.film"
  let priority = 0

  private let films: OpenFilms<FilmLoader>
  private let onNews: (_ film: String, _ news: FilmNews, _ turn: Int) -> Void

  init(
    films: OpenFilms<FilmLoader>,
    onNews: @escaping (_ film: String, _ news: FilmNews, _ turn: Int) -> Void
  ) {
    self.films = films
    self.onNews = onNews
  }

  func makeLoadPlan(for source: VideoAssetSourceDescriptor) -> VideoAssetLoadPlan? {
    let film = source.url.absoluteString
    let onNews = onNews

    let loader = films.load(film) { place in
      FilmLoader(film: film, address: place.address, turn: place.turn) { news, turn in
        onNews(film, news, turn)
      }
    }

    guard let loader else { return nil }

    return VideoAssetLoadPlan(
      assetURL: source.url,
      resourceLoaderDelegate: loader,
      resourceLoaderQueue: loader.queue,
      onAssetDeinit: { loader.stop() }
    )
  }
}
