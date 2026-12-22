import SwiftUI

struct PersonalRAGSettings: View {
    var preferWorkspace = false
    var onConnected: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var original = PersonalRAG()
    @State private var draft = PersonalRAG()
    @State private var approved = false
    @State private var modelURL = ""
    @State private var message = ""
    @State private var ready = false
    @State private var status: PersonalRAGClient.Status?
    @State private var testing: Task<Void, Never>?
    @State private var suspension = MobileRetrieval.suspension()

    private var canReuseToken: Bool {
        !original.token.isEmpty && draft.address == original.address
    }

    private var modeDescription: String {
        switch draft.mode {
        case .local: "仅查本机资料。"
        case .workspace: "共用 Mac 的伙伴与模型，问题和选段由 Mac 处理并保存。可直接读写作品和已接入的个人知识库。未同步资料仍在本机讨论。"
        case .automatic: "连接失败或超时可改查本机。仅解释选段或查本机独有资料时，始终在本机检索。"
        case .remote: "连接失败时停止。仅解释选段或查本机独有资料时，仍在本机检索。"
        }
    }

    var body: some View {
        Form {
            Section {
                Picker("检索方式", selection: $draft.mode) {
                    Text("共用工作区").tag(PersonalRAG.Mode.workspace)
                    Text("仅本地").tag(PersonalRAG.Mode.local)
                    Text("自动").tag(PersonalRAG.Mode.automatic)
                    Text("仅远程").tag(PersonalRAG.Mode.remote)
                }.pickerStyle(.menu)
            } footer: { Text(modeDescription) }
            .listRowBackground(ReadingStyle.surface)
            if draft.mode != .local {
                service
                if draft.mode != .workspace {
                    approval
                    if suspension.active { suspended }
                }
            }
            if !message.isEmpty {
                Label(message, systemImage: "exclamationmark.circle")
                    .font(.callout).foregroundStyle(.red)
                    .listRowBackground(ReadingStyle.surface)
            }
            Button(action: save) {
                Text("保存检索设置").frame(maxWidth: .infinity)
            }
            .buttonStyle(ReadingAction())
            .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
        }
        .scrollContentBackground(.hidden).background(ReadingStyle.paper)
        .tint(ReadingStyle.accent)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("个人检索服务")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(testing != nil)
        .onChange(of: draft) { before, after in
            ready = false
            status = nil
            message = ""
            if before.address != after.address && before.address != "" {
                draft.token = ""
                approved = false
            }
        }
        .onAppear {
            suspension = MobileRetrieval.suspension()
            do {
                original = try PersonalRAG.load()
                draft = original
                if preferWorkspace { draft.mode = .workspace }
                draft.token = ""
                let model = try Credentials.load()
                if !model.key.isEmpty { modelURL = model.baseURL }
                approved = !modelURL.isEmpty && original.approvedModelURL == modelURL
            } catch { message = error.localizedDescription }
        }
        .onDisappear { testing?.cancel() }
    }

    private var service: some View {
        Section {
            TextField("https://私网地址:端口", text: $draft.address)
                .keyboardType(.URL).accessibilityLabel("Mac 私网地址")
            SecureField(canReuseToken ? "已保存 · 输入可替换" : "设备令牌", text: $draft.token)
                .accessibilityLabel("设备令牌")
            Picker(draft.mode == .workspace ? "独立检索策略" : "检索策略", selection: $draft.ranking) {
                Text("关键词").tag(PersonalRAG.Ranking.keyword)
                Text("语义").tag(PersonalRAG.Ranking.semantic)
                Text("混合").tag(PersonalRAG.Ranking.hybrid)
                Text("深度精排").tag(PersonalRAG.Ranking.deep)
            }.pickerStyle(.menu)
            Button(action: test) {
                HStack {
                    if testing != nil { ProgressView() }
                    Text(testing == nil ? "测试连接" : "正在连接…")
                }
            }
            if ready {
                Label("已连接 Mac 个人工作区", systemImage: "checkmark.circle")
            } else if let status {
                LabeledContent("服务", value: status.state == .ready ? "已连接" :
                                status.state == .stale ? "已连接，索引待更新" : "已连接，检索不可用")
                DisclosureGroup("检索详情") {
                    LabeledContent("检索能力", value: status.capabilities.joined(separator: "、"))
                    LabeledContent("索引更新", value: status.indexedAt.flatMap(ShelfFiles.date)?.formatted() ?? "暂无记录")
                }
            }
        } header: { Text("Mac 私网服务").textCase(nil) } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if draft.mode == .workspace {
                    Text("请保持 Mac 上的阅读助理运行。")
                } else {
                    Text("向 Mac 发送问题、范围、资料标识和请求标识，不附选段、文件或历史。")
                }
                Text("设备令牌存入本机钥匙串，换地址时需重新输入。")
                if draft.ranking == .deep { Text("深度精排最长等待 50 秒。") }
            }
        }
        .textInputAutocapitalization(.never).autocorrectionDisabled()
        .listRowBackground(ReadingStyle.surface)
    }

    private var approval: some View {
        Section {
            Toggle("允许将远程摘录发给当前模型", isOn: $approved).disabled(modelURL.isEmpty)
        } footer: {
            if modelURL.isEmpty {
                Text("查原文无需模型。生成回答前，请先保存模型设置。")
            } else {
                Text("选段提问时，摘录会发往 " + modelURL + "。更换模型地址需重新授权。使用远程摘录的问答与引用只存本机。")
            }
        }
        .listRowBackground(ReadingStyle.surface)
    }

    private var suspended: some View {
        Section("自动回退已暂停") {
            if suspension.device {
                Text("请在 Mac 恢复设备授权，再测试已保存的连接，直到服务就绪。换过地址或令牌，请先保存再回来测试。")
            }
            if suspension.access {
                Text("请在 Mac 核对权限并同步书架。联网回到原文档，按原范围重发被拒绝或版本过期的问题。每个问题都需检索成功，测试连接无法解除限制。")
            }
        }
        .font(.callout).listRowBackground(ReadingStyle.surface)
    }

    private func save() {
        do {
            try Credentials.saveItem(PersonalRAG.account, configuration())
            if draft.mode == .workspace, let onConnected { onConnected() }
            else { dismiss() }
        } catch { message = error.localizedDescription }
    }

    private func configuration() throws -> PersonalRAG {
        if draft.mode == .local {
            var disabled = original
            disabled.mode = .local
            disabled.approvedModelURL = nil
            return disabled
        }
        var value = draft
        if value.token.isEmpty && canReuseToken { value.token = original.token }
        value.approvedModelURL = value.mode != .workspace && approved && !modelURL.isEmpty ? modelURL : nil
        return try value.validated()
    }

    private func test() {
        ready = false
        message = ""
        status = nil
        testing = Task {
            defer {
                suspension = MobileRetrieval.suspension()
                testing = nil
            }
            do {
                let value = try configuration()
                if value.mode == .workspace {
                    struct State: Decodable { let ready: Bool }
                    let data = try await WorkspaceClient.send("workspace:status", [], session: UUID(), settings: { value })
                    guard try JSONDecoder().decode(State.self, from: data).ready else { throw PersonalRAGError.invalid }
                    ready = true
                } else { status = try await MobileRetrieval.testConnection(value) }
            }
            catch { if !Task.isCancelled { message = error.localizedDescription } }
        }
    }
}
