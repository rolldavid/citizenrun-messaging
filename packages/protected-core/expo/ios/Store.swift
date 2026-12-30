import Foundation

/// The folder of the client's database: outside every backup, closed until the first unlock.
enum Store {
  static func directory() throws -> URL {
    let files = FileManager.default
    let support = try files.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    var folder = support.appendingPathComponent("protected", isDirectory: true)
    let protection = FileProtectionType.completeUntilFirstUserAuthentication
    try files.createDirectory(
      at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: protection])
    try files.setAttributes([.protectionKey: protection], ofItemAtPath: folder.path)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    return folder
  }
}
