import ExpoModulesCore

/// Starts the sender with the app, also when iOS starts it in the background and no JavaScript runs.
public final class PhotoSenderSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Phone.shared.goOn()

    return true
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    Awake.phone.renew()
    Phone.shared.goOn()
  }

  public func application(
    _ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    // Expo waits for every subscriber to answer, for whichever session it is.
    guard identifier == Phone.sessionName else { return completionHandler() }

    Phone.shared.isWoken(until: completionHandler)
  }
}
