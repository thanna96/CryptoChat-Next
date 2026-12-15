import Security
import SwiftUI
import WireCoreCrypto
import WireCoreCryptoUniffi

#if !targetEnvironment(simulator)
#error("Run this disposable check only in an iOS simulator.")
#endif

@main
struct StoreCheck: App {
    @State private var status = "Checking local storage…"

    var body: some Scene {
        WindowGroup {
            Text(status)
                .padding()
                .task {
                    do {
                        try await openStore()
                        status = "Opened CoreCrypto 12.0.0 with an empty database"
                    } catch {
                        status = "Could not verify the local store"
                    }
                }
        }
    }

    private enum CheckError: Error { case wrongVersion, noRandomSource, unexpectedData }

    private func openStore() async throws {
        guard WireCoreCryptoUniffi.version() == "12.0.0" else { throw CheckError.wrongVersion }
        var key = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, key.count, &key) == errSecSuccess else {
            throw CheckError.noRandomSource
        }

        let files = FileManager.default
        let root = files.temporaryDirectory.appending(path: UUID().uuidString)
        try files.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: root) }
        let db = try await Database.open(
            location: root.appending(path: "probe.db").path,
            key: DatabaseKey(bytes: Data(key))
        )
        let client = try CoreCrypto(database: db)
        let credentials = try await client.findCredentials(
            clientId: nil, publicKey: nil, cipherSuite: nil, credentialType: nil, earliestValidity: nil
        )
        guard credentials.isEmpty else { throw CheckError.unexpectedData }
    }
}
