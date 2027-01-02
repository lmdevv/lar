import Foundation

private final class Loader {
  let place: OpenFilms<Loader>.Place

  init(_ place: OpenFilms<Loader>.Place) { self.place = place }
}

func openFilmsTests() {
  test("a film's name says nothing of its address") {
    let films = OpenFilms<Loader>()
    let film = films.open(address(7))

    expect(film.hasPrefix("lar-film://"), film)
    expect(URL(string: film)?.absoluteString == film, film)

    for secret in ["ticket", "lar.test", "film?", "7="] { expect(!film.contains(secret), film) }

    expect(films.open(address(7)) != film, "each opening has a name of its own")
  }

  test("a loader has the film's address of now, and only those of the film hear of the next") {
    let films = OpenFilms<Loader>()
    let film = films.open(address(0))
    let other = films.open(address(0))
    let first = films.load(film, with: Loader.init)
    let stranger = films.load(other, with: Loader.init)

    expect(films.move(film, to: .init(address: address(1), turn: 1)).first === first)
    expect(stranger?.place.turn == 0)
    expect(films.load(film, with: Loader.init)?.place == .init(address: address(1), turn: 1))
    expect(films.move(film, to: .init(address: address(0), turn: 1)).isEmpty, "a turn is once")
  }

  test("a closed film, or any other address, loads nothing") {
    let films = OpenFilms<Loader>()
    let film = films.open(address(0))

    films.close(film)
    expect(films.load(film, with: Loader.init) == nil)
    expect(films.load(address(0).absoluteString, with: Loader.init) == nil)
  }
}
