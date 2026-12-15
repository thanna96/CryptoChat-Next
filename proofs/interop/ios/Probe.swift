import Security
import SwiftUI
import WireCoreCrypto
import WireCoreCryptoUniffi

#if !targetEnvironment(simulator)
  #error("Synthetic interoperability checks require an iOS simulator.")
#endif

// This endpoint only receives a Welcome and exchanges local MLS application messages.
// No service exists to accept a membership change or grant history.
private final class Receiver: MlsTransport {
  func sendCommitBundle(commitBundle: CommitBundle) async throws {
    throw MlsTransportError.MessageRejected(reason: "Unexpected membership change")
  }

  func prepareForTransport(historySecret: HistorySecret) async -> Data {
    preconditionFailure("History transfer is outside this check")
  }
}

private enum Failure: String, Error {
  case stage, version, keychain, storage, credentials, welcome, membership
  case sender, content, replay, altered, restarted, recovery
}

private struct LocalStore {
  let account: String
  private let location = URL.applicationSupportDirectory.appending(path: "probe.db")
  private var item: [CFString: Any] {
    [
      kSecClass: kSecClassGenericPassword, kSecAttrService: "synthetic-interop",
      kSecAttrAccount: account,
    ]
  }

  private func key(create: Bool) throws -> Data {
    var query = item
    query[kSecReturnData] = true
    var stored: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &stored)
    let exists = FileManager.default.fileExists(atPath: location.path)
    if !create {
      guard exists, status == errSecSuccess, let data = stored as? Data,
        data.count == 32
      else { throw Failure.recovery }
      return data
    }
    guard !exists, status == errSecItemNotFound else { throw Failure.recovery }

    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess
    else { throw Failure.keychain }
    var newItem = item
    newItem[kSecAttrAccessible] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    newItem[kSecValueData] = Data(bytes)
    guard SecItemAdd(newItem as CFDictionary, nil) == errSecSuccess else {
      throw Failure.keychain
    }
    return Data(bytes)
  }

  func open(create: Bool) async throws -> CoreCrypto {
    let bytes = try key(create: create)
    if create {
      try FileManager.default.createDirectory(
        at: URL.applicationSupportDirectory, withIntermediateDirectories: true
      )
    }
    let db = try await Database.open(location: location.path, key: DatabaseKey(bytes: bytes))
    return try CoreCrypto(database: db)
  }

  func keySurvived() throws -> Bool {
    switch SecItemCopyMatching(item as CFDictionary, nil) {
    case errSecSuccess: return true
    case errSecItemNotFound: return false
    default: throw Failure.keychain
    }
  }
}

private struct Exchange {
  let folder = URL.documentsDirectory
  let group = ConversationId(bytes: Data("synthetic-room".utf8))
  let suite = CipherSuite.mls128Dhkemx25519Aes128gcmSha256Ed25519

  private func client(_ index: UInt64) throws -> ClientId {
    let user = try Uuid(uuid: "00000000-0000-4000-8000-00000000000\(index)")
    return ClientId(userId: user, deviceId: DeviceId(id: index), domain: "example.invalid")
  }

  private func text(_ from: String, _ index: Int) -> Data {
    let line = "🌒 e\u{301} · 東京 · مرحبا · 👩🏽‍💻\n"
    return Data(("\(from)/\(index)\n" + String(repeating: line, count: 256)).utf8)
  }

  private func read(_ name: String) throws -> Data {
    try Data(contentsOf: folder.appending(path: name))
  }

  private func enroll(_ sdk: CoreCrypto, _ id: ClientId) async throws {
    let credential = try Credential.basic(cipherSuite: suite, clientId: id)
    let package = try await sdk.transaction { ctx in
      let reference = try await ctx.addCredential(credential: credential)
      return try await ctx.generateKeyPackage(credentialRef: reference, lifetime: nil)
    }
    try package.serialize().write(to: folder.appending(path: "key-package"), options: .atomic)
  }

  private func reject(_ sdk: CoreCrypto, _ payload: Data, duplicate: Bool) async throws {
    do {
      _ = try await sdk.transaction { ctx in
        try await ctx.decryptMessage(conversationId: group, payload: payload)
      }
    } catch CoreCryptoError.Mls(.DuplicateMessage) where duplicate {
      return
    } catch CoreCryptoError.Mls(.Other) where !duplicate {
      return
    }
    throw duplicate ? Failure.replay : Failure.altered
  }

  private func reply(_ sdk: CoreCrypto) async throws {
    let welcome = try Welcome(bytes: read("welcome"))
    let joined = try await sdk.transaction { ctx in
      try await ctx.processWelcomeMessage(welcomeMessage: welcome)
    }
    guard joined.copyBytes() == group.copyBytes() else { throw Failure.welcome }
    let ids = try await sdk.getClientIds(conversationId: group)
    let expected = try [client(1), client(2)].map { $0.copyBytes() }
    guard ids.count == 2, Set(ids.map { $0.copyBytes() }) == Set(expected)
    else { throw Failure.membership }

    var altered = try read("web-0")
    guard !altered.isEmpty else { throw Failure.content }
    altered[altered.count - 1] ^= 1
    try await reject(sdk, altered, duplicate: false)
    for index in [1, 0] {
      let payload = try read("web-\(index)")
      let result = try await sdk.transaction { ctx in
        try await ctx.decryptMessage(conversationId: group, payload: payload)
      }
      guard case .applicationMessage(let plaintext, let sender, _) = result,
        sender.copyBytes() == expected[0]
      else { throw Failure.sender }
      guard plaintext == text("web", index) else { throw Failure.content }
    }
    for index in 0...1 {
      let reply = try await sdk.transaction { ctx in
        try await ctx.encryptMessage(conversationId: group, message: text("ios", index))
      }
      try reply.write(to: folder.appending(path: "ios-\(index)"), options: .atomic)
    }
  }

  func run(_ stage: String) async throws {
    guard WireCoreCryptoUniffi.version() == "12.0.0" else { throw Failure.version }
    // The missing-key control uses an unpopulated slot and leaves the real test
    // slot intact for the separate uninstall/reinstall observation.
    let store = LocalStore(account: stage == "missing-key" ? "absent" : "temporary-store")
    if ["missing-key", "missing-database", "reinstall"].contains(stage) {
      if stage == "missing-key", try store.keySurvived() { throw Failure.storage }
      if stage == "missing-database", try !store.keySurvived() { throw Failure.storage }
      do { _ = try await store.open(create: false) } catch Failure.recovery { return }
      throw Failure.storage
    }
    let sdk = try await store.open(create: stage == "prepare")
    let id = try client(2)
    try await sdk.transaction { ctx in
      try await ctx.mlsInit(clientId: id, transport: Receiver())
    }
    if stage == "prepare" {
      try await enroll(sdk, id)
      return
    }
    let credentials = try await sdk.findCredentials(
      clientId: id, publicKey: nil, cipherSuite: suite, credentialType: nil, earliestValidity: nil
    )
    guard credentials.count == 1 else { throw Failure.credentials }
    switch stage {
    case "reply":
      try await reply(sdk)
    case "replay":
      guard try await sdk.conversationExists(conversationId: group) else { throw Failure.restarted }
      try await reject(sdk, read("web-0"), duplicate: true)
    default:
      throw Failure.stage
    }
  }
}

@main
struct Interop: App {
  @State private var status = "Synthetic SDK check"
  @State private var started = false

  var body: some Scene {
    WindowGroup {
      Text(status).padding().task {
        guard !started else { return }
        started = true
        let stage = ProcessInfo.processInfo.arguments.last ?? ""
        do {
          try await Exchange().run(stage)
          status = "OK"
          if stage == "reinstall" {
            let present = try LocalStore(account: "temporary-store").keySurvived()
            status = present ? "Held surviving key" : "Held empty installation"
          }
        } catch let failure as Failure {
          status = "Failed " + failure.rawValue
        } catch {
          status = "SDK operation failed"
        }
        try? status.write(
          to: URL.documentsDirectory.appending(path: "result"),
          atomically: true, encoding: .utf8
        )
      }
    }
  }
}
