import ExpoModulesCore

/// Gives the app's `URLCache` no room on disk.
///
/// iOS keeps what an app loads there by its address. For a photo that is an address with the
/// person's pass in it, and the file stays after they sign out. The app keeps pictures in a folder
/// of its own instead, by the photo, which it empties (`src/library/kept-pictures.ts`). The image
/// loader refuses this cache too, but iOS asks it only once a download is over, and by then no
/// loader is there to answer.
public final class UrlCacheSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    URLCache.shared.diskCapacity = 0

    return true
  }
}
