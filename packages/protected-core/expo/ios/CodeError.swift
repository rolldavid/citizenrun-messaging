/// Carries one of the codes of the interface and nothing else.
struct CodeError: Error, Equatable {
  let code: String
  static let internalError = CodeError(code: "internal")
}
