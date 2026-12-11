import Combine
import Foundation
import Network

@MainActor
final class Session: ObservableObject {
  let rpc = RPCClient()
  lazy var voice = VoiceClient(rpc: rpc, playSound: playSound)
  @Published var serverAddress: String {
    didSet {
      if oldValue != serverAddress {
        restartSignIn()
        serverPassword = ""
      }
    }
  }
  @Published var identity: String {
    didSet { if oldValue != identity { restartSignIn() } }
  }
  @Published var password = ""
  @Published var serverPassword = ""
  @Published var verificationCode = ""
  @Published var challengeToken: String?
  @Published private(set) var connected = false
  @Published private(set) var recoveringConnection = false
  @Published private(set) var busy = false
  @Published private(set) var serverName = "Ripcord"
  private(set) var serverID: String?
  @Published private(set) var ownUserId = 0
  @Published private(set) var channels: [Channel] = []
  @Published private(set) var userNames: [Int: String] = [:]
  @Published private(set) var messages: [ChatMessage] = []
  @Published private(set) var selectedChannel: Channel?
  @Published private(set) var loadingMessages = false
  @Published private(set) var nextCursor: JSONValue = .null
  @Published var errorMessage: String?
  @Published private var tokens: AuthTokens?
  var authenticated: Bool { tokens != nil }
  var connectionID: UUID? { connected ? generation : nil }
  @Published private var savedRefreshToken: String?
  var canRestoreSignIn: Bool { savedRefreshToken != nil }
  private let signInStore: SignInStore?
  private var auth: AuthClient?
  private var generation = UUID()
  private var connectionTask: Task<String?, Never>?
  private var recoveryTask: Task<Void, Never>?
  private var recoveryFailures = 0
  private var appActive = false
  private var networkAvailable = true
  private let networkMonitor = NWPathMonitor()
  private var subscriptions: [Int] = []
  private var loadGeneration = UUID()
  private var liveMessages: [Int: ChatMessage] = [:]
  private var deletedMessages: Set<Int> = []
  private let clientInstanceId = UUID().uuidString
  private let playSound: @MainActor (SoundEffect) -> Void

  init(
    signInStore: SignInStore? = nil, playSound: (@MainActor (SoundEffect) -> Void)? = nil
  ) {
    self.playSound = playSound ?? SoundEffects().play
    #if DEBUG
      let testAddress = ProcessInfo.processInfo.environment["RIPCORD_TEST_SERVER"]
    #else
      let testAddress: String? = nil
    #endif
    self.signInStore = testAddress == nil ? signInStore : nil
    let savedSignIn = self.signInStore?.load()
    _serverAddress = Published(
      initialValue: testAddress ?? savedSignIn?.serverAddress
        ?? UserDefaults.standard.string(forKey: "serverAddress") ?? "http://localhost:4993")
    _identity = Published(initialValue: savedSignIn?.identity ?? "")
    savedRefreshToken = savedSignIn?.refreshToken
    rpc.onDisconnect = { [weak self] closeCode in
      guard let self, self.connected || self.recoveringConnection else { return }
      let wasConnected = self.connected
      self.connected = false
      self.loadGeneration = UUID()
      self.loadingMessages = false
      // These private close codes are defined by the server's DisconnectCode contract.
      switch closeCode.rawValue {
      case 4000:
        self.recoveringConnection = false
        self.errorMessage = "The server ended your session."
      case 4001:
        self.recoveringConnection = false
        self.errorMessage = "You are banned from this server."
      default:
        self.recoveringConnection = true
        self.errorMessage = nil
      }
      let generation = self.generation
      Task {
        guard self.generation == generation else { return }
        await self.voice.stopLocally()
        guard self.generation == generation else { return }
        if wasConnected, !self.recoveringConnection { self.playSound(.disconnected) }
        self.resumeRecovery()
      }
    }
    networkMonitor.pathUpdateHandler = { [weak self] path in
      let available = path.status != .unsatisfied
      Task { @MainActor [weak self] in
        guard let self, self.networkAvailable != available else { return }
        self.networkAvailable = available
        self.resumeOrCheckConnection()
      }
    }
    networkMonitor.start(queue: DispatchQueue(label: "ripcord.network"))
  }

  deinit { networkMonitor.cancel() }

  func setAppActive(_ active: Bool) {
    guard appActive != active else { return }
    appActive = active
    resumeOrCheckConnection()
  }

  func signIn() async {
    await startConnection(refresh: canRestoreSignIn)
  }

  func reconnect() async {
    guard !busy, authenticated || canRestoreSignIn else { return }
    cancelRecovery()
    await startConnection(refresh: true)
  }

  private var canRecover: Bool { appActive && networkAvailable && recoveringConnection }

  private func resumeOrCheckConnection() {
    guard appActive, networkAvailable else { return }
    guard connected else {
      resumeRecovery()
      return
    }
    let generation = generation
    Task {
      guard self.generation == generation, appActive, networkAvailable, connected else { return }
      await rpc.checkConnection()
    }
  }

  private func resumeRecovery() {
    guard canRecover, !busy, recoveryTask == nil else { return }
    recoveryTask = Task {
      defer { if !Task.isCancelled { recoveryTask = nil } }
      while canRecover, !Task.isCancelled {
        let failure = await startConnection(refresh: true, quietly: true)
        guard !Task.isCancelled, recoveringConnection else { return }
        if connected {
          recoveringConnection = false
          recoveryFailures = 0
          return
        }
        // Finish any in-flight token rotation, but don't charge a failure to an offline
        // or suspended session. A later path/foreground update restarts the loop.
        guard canRecover else { return }
        recoveryFailures += 1
        if recoveryFailures == 3 {
          recoveringConnection = false
          recoveryFailures = 0
          errorMessage = failure.map { "Connection lost. \($0)" } ?? "Connection lost."
          playSound(.disconnected)
          return
        }
        let delay = recoveryFailures * 1_000 + Int.random(in: 0...350)
        do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
      }
    }
  }

  private func cancelRecovery() {
    recoveryTask?.cancel()
    recoveryTask = nil
    recoveringConnection = false
    recoveryFailures = 0
  }

  @discardableResult
  private func startConnection(refresh: Bool, quietly: Bool = false) async -> String? {
    guard !busy else { return nil }
    generation = UUID()
    let generation = generation
    busy = true
    connected = false
    loadGeneration = UUID()
    loadingMessages = false
    errorMessage = nil
    rpc.disconnect()
    let task = Task {
      await authenticateAndConnect(refresh: refresh, quietly: quietly, generation: generation)
    }
    connectionTask = task
    return await task.value
  }

  private func authenticateAndConnect(refresh: Bool, quietly: Bool, generation: UUID) async
    -> String?
  {
    defer {
      if self.generation == generation {
        busy = false
        connectionTask = nil
        resumeRecovery()
      }
    }
    do {
      try checkCurrent(generation)
      guard let url = URL(string: serverAddress),
        ["http", "https"].contains(url.scheme), url.host != nil
      else {
        throw RipcordError.message("Enter an http:// or https:// server address.")
      }
      let auth = self.auth ?? AuthClient(serverURL: url)
      self.auth = auth
      if refresh, let refreshToken = tokens?.refreshToken ?? savedRefreshToken {
        await voice.stopLocally()
        try checkCurrent(generation)
        let refreshed = try await auth.refresh(refreshToken: refreshToken)
        do {
          try checkCurrent(generation)
        } catch {
          // The connection task may be cancelled; revocation must still run.
          await Task { await auth.logout(refreshToken: refreshed.refreshToken) }.value
          throw error
        }
        adoptSignIn(refreshed, url: url)
      } else if tokens == nil, let challengeToken {
        let verified = try await auth.verify2FA(
          challengeToken: challengeToken, code: verificationCode)
        try checkCurrent(generation)
        adoptSignIn(verified, url: url)
      } else if tokens == nil {
        switch try await auth.login(identity: identity, password: password) {
        case .requires2FA(let token):
          try checkCurrent(generation)
          challengeToken = token
          return nil
        case .authenticated(let result):
          try checkCurrent(generation)
          adoptSignIn(result, url: url)
        }
      }
      // Authentication succeeded even if joining this server still needs a retry.
      password = ""
      verificationCode = ""
      challengeToken = nil
      try await connect(url: url, generation: generation)
      try checkCurrent(generation)
      guard connected else { throw RipcordError.message("The server disconnected during setup.") }
      UserDefaults.standard.set(serverAddress, forKey: "serverAddress")
    } catch RefreshError.rejected {
      guard self.generation == generation else { return nil }
      restartSignIn()
      clearServerState()
      errorMessage = "Your session has expired. Sign in again to connect."
    } catch {
      guard self.generation == generation, !(error is CancellationError) else { return nil }
      if !quietly && !recoveringConnection { errorMessage = error.localizedDescription }
      return error.localizedDescription
    }
    return nil
  }

  private func adoptSignIn(_ tokens: AuthTokens, url: URL) {
    if SavedSignIn.canSave(for: url) {
      signInStore?.save(
        SavedSignIn(
          serverAddress: serverAddress, identity: identity, refreshToken: tokens.refreshToken))
    }
    self.tokens = tokens
    savedRefreshToken = nil
  }

  private func checkCurrent(_ generation: UUID) throws {
    try Task.checkCancellation()
    guard self.generation == generation else { throw CancellationError() }
  }

  func restartSignIn() {
    resetSignIn()
    rpc.disconnect()
  }

  private func resetSignIn() {
    generation = UUID()
    cancelRecovery()
    connectionTask?.cancel()
    connectionTask = nil
    connected = false
    busy = false
    if authenticated || canRestoreSignIn { signInStore?.clear() }
    tokens = nil
    savedRefreshToken = nil
    auth = nil
    password = ""
    verificationCode = ""
    challengeToken = nil
    errorMessage = nil
  }

  private func connect(url: URL, generation: UUID) async throws {
    guard let tokens else { throw RipcordError.message("Sign in first.") }
    rpc.disconnect()
    subscriptions = []
    try await rpc.connect(serverURL: url, token: tokens.token, clientInstanceId: clientInstanceId)
    do {
      try checkCurrent(generation)
      let handshake = try await rpc.call("others.handshake")
      try checkCurrent(generation)
      let joined = try await rpc.call(
        "others.joinServer",
        .object([
          "handshakeHash": handshake["handshakeHash"], "password": .string(serverPassword),
        ]))
      try checkCurrent(generation)
      // Reconnect may adopt our old server seat, but native media is not restored.
      // Leave only the seat bound to this socket; the server guards newer sessions.
      _ = try? await rpc.call(
        "voice.leave", .object(["reason": .string("recovery_exhausted")]), mutation: true)
      try checkCurrent(generation)
      if joined["mustChangePassword"].bool == true {
        throw RipcordError.message(
          "Change this account’s password in the web app before using this proof of concept.")
      }
      serverName = joined["serverName"].string ?? "Ripcord"
      serverID = joined["serverId"].string
      ownUserId = joined["ownUserId"].int ?? 0
      voice.ownUserId = ownUserId
      let channels = try joined["channels"].decode([Channel].self).sorted {
        $0.type == $1.type ? $0.position < $1.position : $0.type < $1.type
      }
      if let selectedChannel, !channels.contains(where: { $0.id == selectedChannel.id }) {
        selectChannel(nil)
      }
      voice.speakingChannelIDs = Set(
        joined["channels"].array.compactMap { channel in
          guard let id = channel["id"].int else { return nil }
          // Public channels do not require explicit per-channel grants.
          let allowed =
            channel["private"].bool == false
            || joined["channelPermissions"][String(id)]["permissions"]["SPEAK"].bool == true
          return allowed ? id : nil
        })
      for user in joined["users"].array {
        if let id = user["id"].int { userNames[id] = user["name"].string }
      }
      for path in ["messages.onNew", "messages.onUpdate"] {
        subscriptions.append(
          try await rpc.subscribe(path) { [weak self] event in
            guard let self, self.generation == generation else { return }
            self.receiveMessage(event, isNew: path == "messages.onNew")
          })
        try checkCurrent(generation)
      }
      subscriptions.append(
        try await rpc.subscribe("messages.onDelete") { [weak self] event in
          guard let self, self.generation == generation,
            event["channelId"].int == self.selectedChannel?.id,
            let id = event["messageId"].int
          else { return }
          self.deletedMessages.insert(id)
          self.liveMessages[id] = nil
          self.messages.removeAll { $0.id == id }
        })
      try checkCurrent(generation)
      for path in ["users.onCreate", "users.onUpdate", "users.onJoin"] {
        subscriptions.append(
          try await rpc.subscribe(path) { [weak self] user in
            guard let self, self.generation == generation else { return }
            if let id = user["id"].int { self.userNames[id] = user["name"].string }
          })
        try checkCurrent(generation)
      }
      subscriptions.append(
        try await rpc.subscribe("voice.onSessionReplaced") { [weak self] event in
          guard let self, self.generation == generation,
            event["replacedByClientInstanceId"].string != self.clientInstanceId
          else {
            return
          }
          Task {
            guard self.generation == generation else { return }
            await self.voice.stopLocally()
          }
        })
      try checkCurrent(generation)
      connected = true
      self.channels = channels
      errorMessage = nil
      if let channel = selectedChannel, let current = channels.first(where: { $0.id == channel.id })
      {
        await openChannel(current)
      }
    } catch {
      if self.generation == generation { rpc.disconnect() }
      throw error
    }
  }

  func openChannel(_ channel: Channel) async {
    guard !Task.isCancelled, channels.contains(where: { $0.id == channel.id }) else { return }
    selectChannel(channel)
    if channel.type == "TEXT" { await loadHistory(older: false) }
  }

  private func selectChannel(_ channel: Channel?) {
    selectedChannel = channel
    messages = []
    liveMessages = [:]
    deletedMessages = []
    nextCursor = .null
    loadGeneration = UUID()
    loadingMessages = false
  }

  func loadHistory(older: Bool) async {
    guard let channel = selectedChannel, !loadingMessages else { return }
    let generation = loadGeneration
    loadingMessages = true
    defer { if generation == loadGeneration { loadingMessages = false } }
    do {
      let page = try await rpc.call(
        "messages.get",
        .object([
          "channelId": .number(Double(channel.id)), "cursor": older ? nextCursor : .null,
          "limit": .number(40),
        ]))
      guard generation == loadGeneration else { return }
      let history = try page["messages"].decode([ChatMessage].self)
      var merged = Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
      for message in history where !deletedMessages.contains(message.id) {
        merged[message.id] = message
      }
      for (id, message) in liveMessages { merged[id] = message }
      messages = merged.values.sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
      nextCursor = page["nextCursor"]
    } catch { if generation == loadGeneration { errorMessage = error.localizedDescription } }
  }

  private func receiveMessage(_ value: JSONValue, isNew: Bool) {
    guard let message = try? value.decode(ChatMessage.self) else { return }
    if isNew, connected, message.userId != ownUserId { playSound(.message) }
    guard message.channelId == selectedChannel?.id else { return }
    deletedMessages.remove(message.id)
    liveMessages[message.id] = message
    messages.removeAll { $0.id == message.id }
    messages.append(message)
    messages.sort { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
  }

  func send(_ text: String) async throws {
    guard connected, let channel = selectedChannel, channel.type == "TEXT" else {
      throw RipcordError.message("Open a text channel while connected.")
    }
    _ = try await rpc.call(
      "messages.send",
      .object([
        "channelId": .number(Double(channel.id)), "content": .string(MessageText.html(text)),
        "files": .array([]),
      ]), mutation: true)
  }

  func setVoiceAlerts(
    deviceID: String, channelIDs: Set<Int>, deviceToken: String?, connectionID: UUID
  ) async throws {
    try checkCurrent(connectionID)
    guard connected, let tokens else { throw RipcordError.message("Reconnect to save alerts.") }
    let registration: JSONValue
    if let deviceToken {
      registration = .object([
        "channelIds": .array(channelIDs.sorted().map { .number(Double($0)) }),
        "deviceToken": .string(deviceToken),
        "refreshToken": .string(tokens.refreshToken),
      ])
    } else {
      registration = .null
    }
    _ = try await rpc.call(
      "voiceAlerts.set", .object(["deviceId": .string(deviceID), "registration": registration]),
      mutation: true)
    try checkCurrent(connectionID)
  }

  func signOut() async {
    let auth = auth ?? URL(string: serverAddress).map(AuthClient.init(serverURL:))
    let refreshToken = tokens?.refreshToken ?? savedRefreshToken
    let shouldLeaveVoice = connected && voice.channelId != nil
    resetSignIn()
    let generation = generation
    busy = true
    clearServerState()
    await voice.stopLocally()
    // Explicit sign-out should release the seat rather than start disconnect grace.
    if shouldLeaveVoice, self.generation == generation {
      _ = try? await rpc.call("voice.leave", mutation: true)
    }
    if self.generation == generation {
      rpc.disconnect()
      busy = false
    }
    // Remote revocation is best effort and cannot keep local controls signed in.
    if let auth, let refreshToken { await auth.logout(refreshToken: refreshToken) }
  }

  private func clearServerState() {
    subscriptions = []
    serverPassword = ""
    channels = []
    selectChannel(nil)
    userNames = [:]
    ownUserId = 0
    serverName = "Ripcord"
    serverID = nil
  }
}
