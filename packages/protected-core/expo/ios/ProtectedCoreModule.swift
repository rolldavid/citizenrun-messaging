import ExpoModulesCore

/// Gives calls and answers on, and no key. Every answer is an object: a rejected promise would carry
/// words of the system beside the code.
public final class ProtectedCoreModule: Module {
  private let queue = DispatchQueue(label: "protected-core", qos: .userInitiated)
  private var devices: [Int: (account: String, device: Device)] = [:]
  private var count = 0

  private func answer(_ work: () throws -> [String: Any]) -> [String: Any] {
    do {
      return try work()
    } catch let error as CodeError {
      return ["error": error.code]
    } catch {
      return ["error": CodeError.internalError.code]
    }
  }

  private func find(_ handle: Int) throws -> (account: String, device: Device) {
    guard let found = devices[handle] else { throw CodeError.internalError }
    return found
  }

  /// A call that names a passkey asks the system first. The queue is free while its window is open.
  private func call(
    _ handle: Int, _ name: String, _ input: String, _ done: @escaping ([String: Any]) -> Void
  ) {
    var request: PasskeyRequest?
    let answered = answer {
      let device = try find(handle).device
      request = try PasskeyRequest(call: name, input: input)
      return request == nil ? ["answer": try device.call(name, input)] : [:]
    }
    guard let request else { return done(answered) }
    ask(request) { filled in
      self.queue.async {
        done(self.answer { ["answer": try self.find(handle).device.call(name, filled.get())] })
      }
    }
  }

  private func ask(_ request: PasskeyRequest, _ done: @escaping (Result<String, Error>) -> Void) {
    guard #available(iOS 18.0, *) else {
      return done(.failure(CodeError(code: "passkey_unsupported")))
    }
    Task { @MainActor in
      do {
        guard let window = self.appContext?.utilities?.currentViewController()?.view.window else {
          throw CodeError.internalError
        }
        var (credential, output) = try await Passkey.ask(request, in: window)
        defer { output.resetBytes(in: 0..<output.count) }
        done(.success(try request.filled(credential: credential, output: output)))
      } catch {
        done(.failure(error))
      }
    }
  }

  public func definition() -> ModuleDefinition {
    Name("ProtectedCore")

    AsyncFunction("open") {
      (account: String, input: String, isKept: Bool, hasRecords: Bool) -> [String: Any] in
      self.answer {
        var key: Data
        if isKept {
          key = hasRecords ? try Keys.read(account) : try Keys.create(account)
        } else {
          guard !hasRecords else { throw CodeError(code: "keys_unavailable") }
          key = try Keys.fresh()
        }
        defer { key.resetBytes(in: 0..<key.count) }
        let device = try Device(input: input, key: key)
        self.count += 1
        self.devices[self.count] = (account, device)
        return ["handle": self.count, "answer": device.id]
      }
    }.runOnQueue(queue)

    AsyncFunction("call") { (handle: Int, name: String, input: String, promise: Promise) -> Void in
      self.call(handle, name, input) { promise.resolve($0) }
    }.runOnQueue(queue)

    AsyncFunction("close") { (handle: Int) -> [String: Any] in
      self.devices[handle] = nil
      return ["answer": ""]
    }.runOnQueue(queue)

    AsyncFunction("erase") { (handle: Int) -> [String: Any] in
      self.answer {
        let account = try self.find(handle).account
        self.devices[handle] = nil
        try Keys.delete(account)
        return ["answer": ""]
      }
    }.runOnQueue(queue)

    AsyncFunction("storeDirectory") { () -> [String: Any] in
      self.answer { ["answer": try Store.directory().path] }
    }.runOnQueue(queue)
  }
}
