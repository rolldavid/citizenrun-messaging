import Foundation
import ProtectedCoreRust

/// Carries one of the codes of the interface and nothing else.
struct CodeError: Error, Equatable {
  let code: String
  static let internalError = CodeError(code: "internal")
}

/// The core of one device. It is closed when the last reference goes.
final class Device {
  let id: String
  private let core: OpaquePointer

  init(input: String, key: Data) throws {
    var core: OpaquePointer?
    let bytes = Array(input.utf8)
    let answer = key.withUnsafeBytes { key in
      protected_core_open(
        bytes, bytes.count, key.bindMemory(to: UInt8.self).baseAddress, key.count, &core)
    }
    let id = try Device.read(answer)
    guard let core else { throw CodeError.internalError }
    self.core = core
    self.id = id
  }

  deinit {
    protected_core_close(core)
  }

  func call(_ name: String, _ input: String) throws -> String {
    let (name, input) = (Array(name.utf8), Array(input.utf8))
    return try Device.read(protected_core_call(core, name, name.count, input, input.count))
  }

  private static func read(_ answer: ProtectedCoreAnswer) throws -> String {
    defer { protected_core_free(answer) }
    let text = String(decoding: UnsafeBufferPointer(start: answer.bytes, count: answer.length), as: UTF8.self)
    if answer.is_error { throw CodeError(code: text) }
    return text
  }
}
