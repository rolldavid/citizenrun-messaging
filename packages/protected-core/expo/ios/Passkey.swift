import AuthenticationServices
import CryptoKit

/// Asks the system for a passkey. Its answer goes to the core and to nobody else.
@available(iOS 18.0, *)
@MainActor
final class Passkey: NSObject, ASAuthorizationControllerDelegate,
  ASAuthorizationControllerPresentationContextProviding
{
  private let window: UIWindow
  private var waiting: CheckedContinuation<(credential: Data, output: Data), Error>?

  private init(_ window: UIWindow) {
    self.window = window
  }

  static func ask(_ request: PasskeyRequest, in window: UIWindow) async throws -> (
    credential: Data, output: Data
  ) {
    try await Passkey(window).answer(to: request)
  }

  private func answer(to request: PasskeyRequest) async throws -> (credential: Data, output: Data) {
    let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(
      relyingPartyIdentifier: request.site)
    let asked = provider.createCredentialAssertionRequest(challenge: request.challenge)
    asked.allowedCredentials = request.credentials.map {
      ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0)
    }
    asked.userVerificationPreference = .init(rawValue: request.verification)
    asked.prf = .inputValues(.saltInput1(PasskeyRequest.salt))
    let controller = ASAuthorizationController(authorizationRequests: [asked])
    controller.delegate = self
    controller.presentationContextProvider = self
    // This object lives until the system has answered: the one who waits holds it.
    return try await withCheckedThrowingContinuation { waiting in
      self.waiting = waiting
      controller.performRequests()
    }
  }

  private func end(_ result: Result<(credential: Data, output: Data), Error>) {
    waiting?.resume(with: result)
    waiting = nil
  }

  func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
    window
  }

  func authorizationController(
    controller: ASAuthorizationController,
    didCompleteWithAuthorization authorization: ASAuthorization
  ) {
    guard
      let answer = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion,
      let output = answer.prf?.first
    else { return end(.failure(CodeError(code: "passkey_unsupported"))) }
    end(.success((answer.credentialID, output.withUnsafeBytes { Data($0) })))
  }

  func authorizationController(
    controller: ASAuthorizationController, didCompleteWithError error: Error
  ) {
    let isClosed = (error as? ASAuthorizationError)?.code == .canceled
    end(.failure(CodeError(code: isClosed ? "passkey_cancelled" : "passkey_unsupported")))
  }
}
