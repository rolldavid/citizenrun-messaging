import Foundation

// The folder for files of this moment. Built and run by run-ios.sh.

func expect(_ isRight: Bool, _ what: String) {
  guard isRight else { fatalError(what) }
}

@main struct Test {
  static func main() throws {
    let system = FileManager.default
    let caches = system.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? system.removeItem(at: caches) }
    func names() throws -> [String] {
      try system.subpathsOfDirectory(atPath: caches.path).sorted()
    }
    let folders = ["protected-files", "protected-files/opened", "protected-files/sealed"]
    var files = Files(in: caches)
    try files.empty()
    let folder = try files.directory()
    expect(try names() == folders, "two folders")
    let one = folder.appendingPathComponent("opened/one")
    try Data([1]).write(to: one)
    _ = try files.directory()
    expect(system.fileExists(atPath: one.path), "it stays while the application runs")
    var next = Files(in: caches)
    _ = try next.directory()
    expect(try names() == folders, "nothing of before the start")
    try Data([1]).write(to: one)
    try next.empty()
    expect(try names().isEmpty, "nothing after a device has gone")
    _ = try next.directory()
    expect(try names() == folders, "and there again")
    print("the folder for files is right")
  }
}
