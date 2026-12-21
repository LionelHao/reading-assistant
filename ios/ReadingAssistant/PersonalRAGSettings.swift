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

    var body: some View {
        Form {
            Section {
                Picker("检索方式", selection: $draft.mode) {
                    Text("共用工作区").tag(PersonalRAG.Mode.workspace)
                    Text("仅本地").tag(PersonalRAG.Mode.local)
                    Text("自动").tag(PersonalRAG.Mode.automatic)
                    Text("仅远程").tag(PersonalRAG.Mode.remote)
                }.pickerStyle(.menu)
            } footer: {
                Text(draft.mode == .workspace ? "本人设备共用 Mac 的伙伴、模型、写作和个人知识库。请保持 Mac 阅读助理运行。未同步的资料仍在本机讨论。" : "自动模式在无法连接或超时时回退到本地。仅远程模式遇到故障会停止。仅解释选段和手机独有资料始终在本机检索。")
            }
            if draft.mode != .local {
                Section {
                    TextField("https://私网地址:端口", text: $draft.address).keyboardType(.URL)
                    SecureField(canReuseToken ? "已保存 · 输入可替换" : "设备令牌", text: $draft.token)
                    Picker(draft.mode == .workspace ? "独立检索策略" : "检索策略", selection: $draft.ranking) {
                        Text("关键词").tag(PersonalRAG.Ranking.keyword)
                        Text("语义").tag(PersonalRAG.Ranking.semantic)
                        Text("混合").tag(PersonalRAG.Ranking.hybrid)
                        Text("深度精排").tag(PersonalRAG.Ranking.deep)
                    }
                } header: { Text("Mac 私网服务") } footer: {
                    Text(draft.mode == .workspace ? "问题和选段交给 Mac 按桌面规则检索、生成和保存。打开工作区可读写同一份作品和个人知识库，无需逐项授权。设备令牌保存在本机钥匙串。" : "当前问题、范围和资料标识会发往这台 Mac。不会附上选段、文件或历史。令牌只保存在本机钥匙串，更换地址后请重新输入。深度精排最长等待 50 秒。")
                }
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                if draft.mode != .workspace {
                    Section {
                        Toggle("允许把远程摘录交给当前模型", isOn: $approved).disabled(modelURL.isEmpty)
                    } footer: {
                        Text(modelURL.isEmpty ? "书架的「知识检索」可直接查原文，无需模型。需要生成回答时，请先保存模型设置。" :
                             "「知识检索」只查原文。选段提问生成回答时，摘录会发往 " + modelURL + "。使用远程检索的问答和引用只保存在本机。更换模型地址后需重新授权。")
                    }
                }
                Section("连接状态") {
                    Button(testing == nil ? "测试连接" : "正在连接…", action: test)
                    if ready { Label("已连接 Mac 个人工作区", systemImage: "checkmark.circle") }
                    else if let status {
                        LabeledContent("服务", value: status.state == .ready ? "已连接" :
                                        status.state == .stale ? "已连接，索引待更新" : "已连接，检索不可用")
                        LabeledContent("检索能力", value: status.capabilities.joined(separator: "、"))
                        LabeledContent("索引更新", value: status.indexedAt.flatMap(ShelfFiles.date)?.formatted() ?? "暂无记录")
                    } else if message.isEmpty && testing == nil { Text("未测试").foregroundStyle(.secondary) }
                }
                if draft.mode != .workspace && suspension.active {
                    Section("自动回退已暂停") {
                        if suspension.device {
                            Text("请在 Mac 上恢复设备授权，再测试已保存的连接，直到服务就绪。更换地址或令牌后，请先保存，再回来测试。")
                        }
                        if suspension.access {
                            Text("请在 Mac 上确认资料权限并同步书架，然后联网回到原文档，按原范围重新发送曾被拒绝或版本过期的问题。每个问题都需检索成功，测试连接无法解除资料限制。")
                        }
                    }
                }
            }
            if !message.isEmpty { Text(message).foregroundStyle(.red) }
            Button("保存检索设置") {
                do {
                    try Credentials.saveItem(PersonalRAG.account, configuration())
                    if draft.mode == .workspace, let onConnected { onConnected() }
                    else { dismiss() }
                } catch { message = error.localizedDescription }
            }
        }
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
