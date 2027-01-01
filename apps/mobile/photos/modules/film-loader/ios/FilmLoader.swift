import AVFoundation
import UniformTypeIdentifiers

/// What JavaScript hears of a film, as the events of `FilmLoaderModule`.
enum FilmNews: String, CaseIterable {
  /// It can't go on at its address, and waits for the next one.
  case lost = "onLost"
  /// It does again.
  case back = "onBack"
  /// It became another file, and loads no more.
  case changed = "onChanged"
}

/// Gives iOS one film in one go, asked for from the server piece by piece. `FilmPlan` decides all of
/// it, and this does what it says. It keeps nothing: what was watched is gone with the player.
final class FilmLoader: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate {
  /// The one queue everything here runs on.
  let queue = DispatchQueue(label: "lar.film")

  /// What JavaScript calls the film.
  let film: String

  private var plan: FilmPlan
  private var session: URLSession?
  /// What iOS waits for, by the number the plan knows it by.
  private var asks: [Int: AVAssetResourceLoadingRequest] = [:]
  private var asked = 0
  /// What is on its way, and the number of each by what iOS calls it.
  private var tasks: [Int: URLSessionDataTask] = [:]
  private var calls: [Int: Int] = [:]
  /// Hears how the film goes, and in which turn.
  private let onNews: (_ news: FilmNews, _ turn: Int) -> Void

  init(
    film: String,
    address: URL,
    turn: Int,
    onNews: @escaping (_ news: FilmNews, _ turn: Int) -> Void
  ) {
    self.film = film
    self.onNews = onNews
    plan = FilmPlan(address: address, turn: turn)
    super.init()

    let calls = OperationQueue()
    calls.underlyingQueue = queue
    calls.maxConcurrentOperationCount = 1

    let settings = URLSessionConfiguration.ephemeral
    settings.urlCache = nil
    settings.requestCachePolicy = .reloadIgnoringLocalCacheData

    session = URLSession(configuration: settings, delegate: self, delegateQueue: calls)
  }

  /// Lets go of what is on its way. The session holds on to its delegate until then.
  func stop() {
    queue.async { [self] in
      take(plan.stop())
      asks = [:]
      session?.invalidateAndCancel()
      session = nil
    }
  }

  /// Goes on with the film's next address.
  func goOn(at address: URL, turn: Int) {
    queue.async { [self] in take(plan.goOn(at: address, turn: turn)) }
  }

  // MARK: - What iOS asks

  func resourceLoader(
    _: AVAssetResourceLoader,
    shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest
  ) -> Bool {
    asked += 1
    asks[asked] = request
    take(plan.asked(asked, for: wanted(by: request)))

    return true
  }

  func resourceLoader(
    _: AVAssetResourceLoader,
    didCancel request: AVAssetResourceLoadingRequest
  ) {
    guard let id = asks.first(where: { $0.value === request })?.key else { return }

    asks[id] = nil
    take(plan.cancelled(id))
  }

  private func wanted(by request: AVAssetResourceLoadingRequest) -> Wanted {
    guard let data = request.dataRequest else { return .about }

    if data.requestsAllDataToEndOfResource { return .rest(from: data.requestedOffset) }

    // One that asks for no byte may still ask what the film is.
    return data.requestedLength == 0 && request.contentInformationRequest != nil
      ? .about : .bytes(from: data.requestedOffset, count: Int64(data.requestedLength))
  }

  // MARK: - What the server answers

  func urlSession(
    _: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let call = calls[dataTask.taskIdentifier] else {
      completionHandler(.cancel)

      return
    }

    let answer = response as? HTTPURLResponse

    take(
      plan.answered(
        call,
        Answer(
          status: answer?.statusCode ?? 0,
          range: answer?.value(forHTTPHeaderField: "Content-Range"),
          type: answer?.mimeType,
          tag: answer?.value(forHTTPHeaderField: "ETag")
        )
      )
    )

    // The plan may have ended it.
    completionHandler(tasks[call] == nil ? .cancel : .allow)
  }

  func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let call = calls[dataTask.taskIdentifier] else { return }

    take(plan.came(data.count, for: call), with: data)
  }

  func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let call = calls.removeValue(forKey: task.taskIdentifier) else { return }

    tasks[call] = nil
    take(plan.ended(call, isBroken: error != nil))
  }

  // MARK: - What the plan says

  private func take(_ steps: [Step], with data: Data = Data()) {
    for step in steps { take(step, with: data) }
  }

  private func take(_ step: Step, with data: Data) {
    switch step {
    case .start(let call): start(call)
    case .end(let call): end(call)
    case .tell(let ask, let about): tell(asks[ask]?.contentInformationRequest, about)
    case .give(let ask, let count): asks[ask]?.dataRequest?.respond(with: data.prefix(count))
    case .finish(let ask): asks.removeValue(forKey: ask)?.finishLoading()
    case .lost(let turn): onNews(.lost, turn)
    case .back(let turn): onNews(.back, turn)
    case .changed(let turn): onNews(.changed, turn)
    }
  }

  private func start(_ call: Call) {
    var request = URLRequest(url: call.address)

    request.setValue(call.range, forHTTPHeaderField: "Range")

    guard let task = session?.dataTask(with: request) else { return }

    tasks[call.id] = task
    calls[task.taskIdentifier] = call.id
    task.resume()
  }

  private func end(_ call: Int) {
    guard let task = tasks.removeValue(forKey: call) else { return }

    calls[task.taskIdentifier] = nil
    task.cancel()
  }

  private func tell(_ request: AVAssetResourceLoadingContentInformationRequest?, _ about: About) {
    request?.contentType = about.type.flatMap { UTType(mimeType: $0)?.identifier }
    request?.contentLength = about.length
    request?.isByteRangeAccessSupported = true
  }
}
