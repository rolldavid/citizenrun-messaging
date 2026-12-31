import Foundation

/// The files that a call makes. They are for this moment alone: a folder of the caches, outside every
/// backup, emptied when the application starts and when a device goes.
struct Files {
  let folder: URL
  private var isEmptied = false

  init(in caches: URL) {
    folder = caches.appendingPathComponent("protected-files", isDirectory: true)
  }

  /// What was opened is closed while the phone is locked. What is sealed says nothing to anybody, and an
  /// upload has to read it then too.
  private static let folders: [(name: String, protection: FileProtectionType)] = [
    ("sealed", .completeUntilFirstUserAuthentication), ("opened", .completeUnlessOpen),
  ]

  mutating func directory() throws -> URL {
    if !isEmptied { try empty() }
    isEmptied = true
    for (name, protection) in Self.folders {
      let one = folder.appendingPathComponent(name, isDirectory: true)
      try FileManager.default.createDirectory(
        at: one, withIntermediateDirectories: true, attributes: [.protectionKey: protection])
    }
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var folder = folder
    try folder.setResourceValues(values)
    return folder
  }

  func empty() throws {
    guard FileManager.default.fileExists(atPath: folder.path) else { return }
    try FileManager.default.removeItem(at: folder)
  }
}
