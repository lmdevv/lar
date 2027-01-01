import ExpoModulesCore
import Photos

/// Gives a photo's own files to the phone's photo library and to other apps.
///
/// It only ever adds to the library, so iOS asks the person for that alone and the app can read
/// none of their photos.
public final class PhotoExportModule: Module {
  private let sheet = ShareSheet()

  public func definition() -> ModuleDefinition {
    Name("PhotoExport")

    /// Asks the person, the first time, whether the app may add photos. Answers whether it may.
    AsyncFunction("askToAdd") { () async -> Bool in
      let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)

      return status == .authorized || status == .limited
    }

    /// Adds one photo or video. A clip makes it a Live Photo, whose two files iOS pairs by the
    /// identifier the camera wrote into both.
    AsyncFunction("save") { (files: SavedFiles) async throws in
      try await PHPhotoLibrary.shared().performChanges {
        let request = PHAssetCreationRequest.forAsset()
        let options = PHAssetResourceCreationOptions()

        options.originalFilename = files.file.lastPathComponent
        request.addResource(with: files.isVideo ? .video : .photo, fileURL: files.file, options: options)

        if let clip = files.clip {
          let paired = PHAssetResourceCreationOptions()

          paired.originalFilename = clip.lastPathComponent
          request.addResource(with: .pairedVideo, fileURL: clip, options: paired)
        }
      }
    }

    /// Opens the share sheet with files, and answers once it is closed: the files are needed until
    /// then. It always answers, also for a sheet that iOS does not show.
    AsyncFunction("share") { (files: [URL]) async throws in
      try await self.sheet.share(files) { self.appContext?.utilities?.currentViewController() }
    }

    /// How many bytes still fit on the phone, with what iOS would clear for them.
    AsyncFunction("room") { () -> Int64 in
      let disk = URL(fileURLWithPath: NSHomeDirectory())
      let about = try? disk.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])

      return about?.volumeAvailableCapacityForImportantUsage ?? .max
    }

    /// Closes the share sheet, as when the person is signed out.
    AsyncFunction("closeShare") { () async in
      await self.sheet.close()
    }
  }
}

/// A photo or video on the phone's disk, and the clip of a Live Photo.
struct SavedFiles: Record {
  @Field var file: URL = URL(fileURLWithPath: "/")
  @Field var isVideo: Bool = false
  @Field var clip: URL?
}
