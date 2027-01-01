import AuthenticationServices
import CryptoKit

/// Asks the system for a passkey, or to make one.
@MainActor
final class Passkey: NSObject, ASAuthorizationControllerDelegate,
  ASAuthorizationControllerPresentationContextProviding
{
  private let window: UIWindow
  private var waiting: CheckedContinuation<PasskeyAnswer, Error>?

  private init(_ window: UIWindow) {
    self.window = window
  }

  static func answer(to request: PasskeyRequest, in window: UIWindow) async throws -> PasskeyAnswer {
    try await Passkey(window).answer(to: request)
  }

  private func answer(to request: PasskeyRequest) async throws -> PasskeyAnswer {
    let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(
      relyingPartyIdentifier: request.site)
    let wanted: ASAuthorizationRequest =
      if let person = request.person {
        making(request, for: person, with: provider)
      } else {
        asking(request, with: provider)
      }
    let controller = ASAuthorizationController(authorizationRequests: [wanted])
    controller.delegate = self
    controller.presentationContextProvider = self
    // This object lives until the system has answered: the one who waits holds it.
    return try await withCheckedThrowingContinuation { waiting in
      self.waiting = waiting
      controller.performRequests()
    }
  }

  // Both ask for the face, the finger or the code of the phone, whatever the request says.
  private func asking(
    _ request: PasskeyRequest, with provider: ASAuthorizationPlatformPublicKeyCredentialProvider
  ) -> ASAuthorizationRequest {
    let wanted = provider.createCredentialAssertionRequest(challenge: request.challenge)
    wanted.allowedCredentials = Self.named(request.credentials)
    wanted.userVerificationPreference = .required
    if #available(iOS 18.0, *), request.isForChats {
      wanted.prf = .inputValues(.saltInput1(PasskeyRequest.salt))
    }
    return wanted
  }

  private func making(
    _ request: PasskeyRequest, for person: PasskeyRequest.Person,
    with provider: ASAuthorizationPlatformPublicKeyCredentialProvider
  ) -> ASAuthorizationRequest {
    let wanted = provider.createCredentialRegistrationRequest(
      challenge: request.challenge, name: person.name, userID: person.id)
    wanted.displayName = person.displayName
    wanted.userVerificationPreference = .required
    if #available(iOS 17.4, *) {
      wanted.excludedCredentials = Self.named(request.credentials)
    }
    if #available(iOS 18.0, *) {
      wanted.prf =
        request.isForChats ? .inputValues(.saltInput1(PasskeyRequest.salt)) : .checkForSupport
    }
    return wanted
  }

  private static func named(_ credentials: [Data])
    -> [ASAuthorizationPlatformPublicKeyCredentialDescriptor]
  {
    credentials.map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
  }

  private func end(_ result: Result<PasskeyAnswer, Error>) {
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
    if let given = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
      end(.success(Self.asked(given)))
    } else if let given = authorization.credential
      as? ASAuthorizationPlatformPublicKeyCredentialRegistration,
      let attestation = given.rawAttestationObject
    {
      end(.success(Self.made(given, attestation)))
    } else {
      end(.failure(CodeError(code: "passkey_unsupported")))
    }
  }

  private static func asked(_ given: ASAuthorizationPlatformPublicKeyCredentialAssertion)
    -> PasskeyAnswer
  {
    var secret: PasskeySecret?
    if #available(iOS 18.0, *) { secret = given.prf.map { bytes($0.first) } }
    return PasskeyAnswer(
      credential: given.credentialID,
      attachment: attachment(of: given),
      clientData: given.rawClientDataJSON,
      said: .asked(
        authenticatorData: given.rawAuthenticatorData, signature: given.signature,
        person: given.userID),
      secret: secret,
      canGiveSecret: secret != nil)
  }

  private static func made(
    _ given: ASAuthorizationPlatformPublicKeyCredentialRegistration, _ attestation: Data
  ) -> PasskeyAnswer {
    var secret: PasskeySecret?
    var canGive = false
    if #available(iOS 18.0, *), let prf = given.prf {
      secret = prf.first.map(bytes)
      canGive = prf.isSupported
    }
    return PasskeyAnswer(
      credential: given.credentialID,
      attachment: attachment(of: given),
      clientData: given.rawClientDataJSON,
      said: .made(attestation: attestation),
      secret: secret,
      canGiveSecret: canGive || secret != nil)
  }

  private static func bytes(_ key: SymmetricKey) -> PasskeySecret {
    PasskeySecret(key.withUnsafeBytes { Data($0) })
  }
  private static func attachment(of given: ASAuthorizationPlatformPublicKeyCredentialAssertion)
    -> String?
  {
    guard #available(iOS 16.6, *) else { return nil }
    return word(for: given.attachment)
  }
  private static func attachment(of given: ASAuthorizationPlatformPublicKeyCredentialRegistration)
    -> String?
  {
    guard #available(iOS 16.6, *) else { return nil }
    return word(for: given.attachment)
  }
  @available(iOS 16.6, *)
  private static func word(for attachment: ASAuthorizationPublicKeyCredentialAttachment) -> String? {
    switch attachment {
    case .platform: "platform"
    case .crossPlatform: "cross-platform"
    @unknown default: nil
    }
  }

  func authorizationController(
    controller: ASAuthorizationController, didCompleteWithError error: Error
  ) {
    let code = (error as? ASAuthorizationError)?.code
    var isThere = false
    if #available(iOS 18.0, *) { isThere = code == .matchedExcludedCredential }
    let word =
      isThere ? "passkey_exists" : code == .canceled ? "passkey_cancelled" : "passkey_unsupported"
    end(.failure(CodeError(code: word)))
  }
}
