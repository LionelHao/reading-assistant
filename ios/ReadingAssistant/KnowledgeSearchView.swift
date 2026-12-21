import SwiftUI
import CoreData

struct KnowledgeSearchView: View {
    private struct Choice: Identifiable {
        let id, title: String
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @FetchRequest(sortDescriptors: [SortDescriptor(\Book.title)]) private var books: FetchedResults<Book>
    @State private var enabled = false
    @State private var choices: [Choice] = []
    @State private var query = ""
    @State private var scope = KnowledgeSearch.Scope.all
    @State private var document = ""
    @State private var work: Task<Void, Never>?
    @State private var result: KnowledgeSearch.Result?
    @State private var reference: CloudReference?
    @State private var error: String?
    @FocusState private var typing: Bool

    private var ready: Bool {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return enabled && !text.isEmpty && text.utf16.count <= 500 &&
            (scope != .current || choices.contains { $0.id == document })
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 17) {
                    if enabled { controls }
                    else {
                        Label("个人检索服务尚未启用", systemImage: "lock")
                            .font(ReadingStyle.heading(21))
                        Text("在设置中选择「自动」或「仅远程」，填入 Mac 私网地址和设备令牌后保存。")
                        NavigationLink("设置个人检索服务") { PersonalRAGSettings() }
                            .buttonStyle(ReadingAction())
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                    if let result { results(result) }
                    else if work == nil {
                        Text("查询只发往你设置的 Mac。这里不调用生成模型，不保存或同步检索记录。")
                            .font(.footnote).foregroundStyle(ReadingStyle.muted)
                    }
                }
                .frame(maxWidth: 720, alignment: .leading)
                .padding(20)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(ReadingStyle.paper)
            .foregroundStyle(ReadingStyle.ink)
            .navigationTitle("知识检索").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    NavigationLink { PersonalRAGSettings() } label: {
                        ReadingStyle.icon("settings").accessibilityHidden(false)
                    }.accessibilityLabel("个人检索设置")
                }
            }
            .sheet(item: $reference) { SourceDetails(source: $0) }
            .onAppear(perform: refresh)
            .onDisappear(perform: stop)
            .onChange(of: books.map(\.id)) { _, _ in refresh() }
            .onChange(of: phase) { _, value in
                if value == .active { refresh() }
                if value == .background { reset() }
            }
            .onChange(of: scope) { _, _ in reset() }
            .onChange(of: document) { _, _ in reset() }
            .onChange(of: query) { _, _ in reset() }
        }
        .tint(ReadingStyle.accent)
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 14) {
            Picker("范围", selection: $scope) {
                ForEach(KnowledgeSearch.Scope.allCases, id: \.self) { value in
                    Text(value.title).tag(value)
                }
            }.pickerStyle(.segmented)
            if scope == .current {
                if choices.isEmpty {
                    Text("请先在 iCloud 书架同步要查的资料。").font(.footnote).foregroundStyle(ReadingStyle.muted)
                } else {
                    Picker("指定书", selection: $document) {
                        Text("选择已同步的书或文章").tag("")
                        ForEach(choices) { item in Text(item.title).tag(item.id) }
                    }.pickerStyle(.menu)
                }
            }
            HStack(spacing: 10) {
                TextField("输入关键词或问题", text: $query)
                    .focused($typing).submitLabel(.search).onSubmit(submit)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .padding(.horizontal, 12).frame(minHeight: 44)
                    .background(ReadingStyle.surface, in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(ReadingStyle.rule))
                if work != nil {
                    Button("停止", action: stop).buttonStyle(ReadingAction())
                } else {
                    Button("检索", action: submit).buttonStyle(ReadingAction()).disabled(!ready)
                }
            }
            if query.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 500 {
                Text("查询最多 500 个字符。").font(.footnote).foregroundStyle(.red)
            }
            if work != nil { ProgressView("正在查阅获准的资料…") }
        }
    }

    @ViewBuilder private func results(_ result: KnowledgeSearch.Result) -> some View {
        Text("\(result.scope.title) · \(result.sources.count) 条原文 · 服务检索 \(Int(result.serviceMS)) ms · 共 \(Int(result.totalMS)) ms")
            .font(.footnote.monospacedDigit()).foregroundStyle(ReadingStyle.muted)
        ForEach(result.degraded, id: \.self) { reason in
            Label(reason == "index_stale" ? "部分资料的索引待更新。" :
                  reason == "model_unavailable" ? "语义检索暂不可用，已使用关键词。" : "深度精排暂不可用，已保留初步排序。",
                  systemImage: "exclamationmark.triangle").font(.footnote)
        }
        if result.sources.isEmpty {
            ContentUnavailableView("未找到相关原文", systemImage: "text.magnifyingglass",
                                   description: Text("试试其他关键词，或调整检索范围。"))
        }
        ForEach(result.sources) { source in
            VStack(alignment: .leading, spacing: 10) {
                Text(source.title ?? "原文").font(ReadingStyle.heading(19, relativeTo: .headline))
                if let path = source.path, let locator = source.locator, let sha = source.version {
                    Text(verbatim: "\(path) · \(locator)\n提交 \(sha)")
                        .font(.caption.monospaced()).foregroundStyle(ReadingStyle.muted).textSelection(.enabled)
                } else {
                    Text(location(source)).font(.footnote).foregroundStyle(ReadingStyle.muted)
                }
                Text(verbatim: source.text ?? "").lineSpacing(4).textSelection(.enabled)
                if source.kind == "library" {
                    if choices.contains(where: { $0.id == source.document }) {
                        Button { reference = source } label: {
                            Label("定位原文", systemImage: "book")
                        }.font(.subheadline.weight(.semibold)).frame(minHeight: 44)
                    } else {
                        Text("本机没有对应版本，仅展示摘录。").font(.footnote).foregroundStyle(ReadingStyle.muted)
                    }
                }
            }
            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
            .background(ReadingStyle.surface, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(ReadingStyle.rule))
        }
    }

    private func location(_ source: CloudReference) -> String {
        var parts = ["书架"]
        if let page = source.page { parts.append("第 \(page) 页") }
        if let section = source.sectionPath, !section.isEmpty { parts.append(section) }
        if let start = source.start, let end = source.end { parts.append("第 \(start + 1)–\(end) 字") }
        else if source.page == nil { parts.append("无精确位置") }
        return parts.joined(separator: " · ")
    }

    private func refresh() {
        reset()
        do {
            enabled = try PersonalRAG.load().mode != .local
            let catalog = try MobileCatalog.load()
            var seen = Set<String>()
            choices = books.compactMap { book in
                guard !book.isDeleted, let id = ShelfFiles.cachedID(book.id),
                      catalog.formats[id] != nil, seen.insert(id).inserted else { return nil }
                return Choice(id: id, title: book.title)
            }
            if !choices.contains(where: { $0.id == document }) { document = "" }
        } catch {
            enabled = false
            self.error = "无法读取检索设置或书架目录，请解锁后重试。"
        }
    }

    private func stop() {
        work?.cancel()
        work = nil
    }

    private func reset() {
        stop()
        result = nil
        error = nil
    }

    private func submit() {
        guard ready, work == nil else { return }
        typing = false
        reset()
        work = Task { @MainActor in
            defer { if !Task.isCancelled { work = nil } }
            do {
                let response = try await KnowledgeSearch().search(query, scope: scope, document: document)
                try Task.checkCancellation()
                result = response
            } catch is CancellationError {
                if !Task.isCancelled { error = "检索已取消。" }
            } catch {
                guard !Task.isCancelled else { return }
                self.error = error is PersonalRAGError || error is ReadingError
                    ? error.localizedDescription : "无法完成检索，请检查服务和书架权限。"
            }
        }
    }
}
