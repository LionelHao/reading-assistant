import SwiftUI

struct SharedHistoryView: View {
    let client: SharedDiscussion
    let book: Book
    let goBack: (Passage) -> Void
    let didRemove: (Passage?) -> Void
    let onLoad: ([SharedDiscussion.Summary]) -> Void
    let open: (String?) -> Void

    @State private var records: [SharedDiscussion.Summary]?
    @State private var local = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            Picker("讨论记录", selection: $local) {
                Text("共用讨论").tag(false)
                Text("本机记录").tag(true)
            }.pickerStyle(.segmented).padding(12)
            if local {
                HistoryView(book: book, goBack: goBack, didRemove: didRemove)
            } else if let records {
                List {
                    if !records.contains(where: { $0.anchor.scope == "document" }) {
                        Button { open(nil) } label: {
                            Label(book.isWeb ? "讨论全文" : "讨论整本书", systemImage: "text.bubble")
                        }.listRowBackground(ReadingStyle.surface)
                    }
                    ForEach(records) { row in
                        Button { open(row.id) } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(row.anchor.scope == "document" ? "全文讨论" : row.anchor.text)
                                    .lineLimit(3).multilineTextAlignment(.leading).foregroundStyle(ReadingStyle.ink)
                                HStack {
                                    Text("\(row.turns) 轮")
                                    if let time = ShelfFiles.date(row.updatedAt) {
                                        Text(time.formatted(date: .abbreviated, time: .shortened))
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                }.font(.caption).foregroundStyle(ReadingStyle.muted)
                            }.padding(.vertical, 5)
                        }.listRowBackground(ReadingStyle.surface)
                    }
                }.scrollContentBackground(.hidden).refreshable { await load() }
            } else if let error {
                ContentUnavailableView {
                    Label("未能打开共用讨论", systemImage: "text.bubble")
                } description: { Text(error) } actions: {
                    Button("重新载入") { Task { await load() } }
                }
            } else { ProgressView("正在打开讨论…").frame(maxHeight: .infinity) }
        }
        .background(ReadingStyle.paper)
        .task { await load() }
    }

    @MainActor private func load() async {
        error = nil
        do {
            let list = try await client.history()
            records = list
            onLoad(list)
        } catch {
            if !Task.isCancelled {
                records = nil
                onLoad([])
                self.error = error.localizedDescription
            }
        }
    }
}

struct SharedDiscussionView: View {
    typealias Session = SharedDiscussion.Session
    typealias Turn = SharedDiscussion.Turn
    typealias Speech = SharedDiscussion.Speech
    private enum Submission {
        case question
        case retry(Turn, Speech?, web: Bool)
        case accept(query: String?)
    }

    let client: SharedDiscussion
    let initialID: String?
    let passage: Passage?
    let goBack: (Passage) -> Void
    let makeAnchor: () throws -> [String: Any]
    let created: (String) -> Void

    @State private var session: Session?
    @State private var roster: SharedDiscussion.Roster?
    @State private var partners: [String] = []
    @State private var exchange = false
    @State private var question = ""
    @State private var progress: String?
    @State private var error: String?
    @State private var work: Task<Void, Never>?
    @State private var retryWeb: (Turn, Speech?)?
    @State private var source: CloudReference?
    @State private var resolving = false
    @State private var review: Session?
    @State private var marking: Session?
    @State private var writing = false
    @State private var offerID: String?
    @FocusState private var editing: Bool

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if let passage { ExcerptCard(passage: passage, goBack: goBack) }
                    else if let anchor = session?.anchor, !anchor.text.isEmpty {
                        Text(anchor.text).textSelection(.enabled).padding().background(ReadingStyle.wash)
                    } else { Label("全文讨论", systemImage: "book") }
                    ForEach(session?.turns ?? []) { row in turnView(row) }
                    if let session, let roster, let last = session.turns.last, last.state != "streaming", progress == nil {
                        if offerID == last.id, let suggestion = last.suggestion {
                            SharedSuggestion(suggestion: suggestion, roster: roster,
                                             accept: { send(.accept(query: $0)) }, decline: {
                                offerID = nil
                                decide("正在关闭建议…") { try await client.dismiss(session) }
                            }).id(last.id)
                        }
                        archive(session)
                    }
                    if let error { Text(error).foregroundStyle(.red).font(.footnote) }
                    if resolving { ProgressView("正在核对引用…") }
                    Color.clear.frame(height: 1).id("latest")
                }.padding(18)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: session?.turns.last?.id) { _, _ in scroll.scrollTo("latest") }
            .onChange(of: progress) { _, _ in scroll.scrollTo("latest") }
            .onChange(of: error) { _, _ in scroll.scrollTo("latest") }
        }
        .foregroundStyle(ReadingStyle.ink)
        .background(ReadingStyle.paper)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let progress {
                HStack {
                    ProgressView(progress)
                    Spacer()
                    if work != nil { Button("停止") { work?.cancel() }.frame(minHeight: 44) }
                }.padding(.horizontal, 16).padding(.vertical, 8).background(ReadingStyle.surface)
            } else { composer }
        }
        .task { await refresh() }
        .onDisappear { work?.cancel() }
        .sheet(item: $source) { SourceDetails(source: $0) }
        .sheet(item: $marking) { SharedQualityView(client: client, owner: $0) }
        .sheet(item: $review) { snapshot in
            SharedArchiveReview(snapshot: snapshot) { approved in
                review = nil
                decide("正在提交选择…") {
                    session = try await client.respond(snapshot, approved: approved)
                }
            }
        }
        .fullScreenCover(isPresented: $writing) { WorkspaceView(screen: .writing) }
        .confirmationDialog("重试时允许本轮联网查证？", isPresented: Binding(
            get: { retryWeb != nil }, set: { if !$0 { retryWeb = nil } }
        ), titleVisibility: .visible, presenting: retryWeb) { attempt in
            Button("同意联网并重试") { send(.retry(attempt.0, attempt.1, web: true)) }
            Button("取消", role: .cancel) {}
        } message: { attempt in Text(attempt.0.question) }
    }

    @ViewBuilder private func turnView(_ turn: Turn) -> some View {
        Text(turn.question).textSelection(.enabled).lineSpacing(4).padding(13)
            .background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 14))
            .frame(maxWidth: .infinity, alignment: .trailing)
        if let speeches = turn.speeches, !speeches.isEmpty {
            ForEach(speeches) { speech in
                reply(turn, speech: speech)
            }
        } else { reply(turn, speech: nil) }
        if turn.truncated == true { Text("回复达到了长度上限。").font(.caption).foregroundStyle(ReadingStyle.muted) }
    }

    private func reply(_ turn: Turn, speech: Speech?) -> some View {
        let state = speech?.state ?? turn.state
        let status = ["streaming": "正在回复", "failed": "生成失败", "cancelled": "已停止",
                      "interrupted": "已中断", "pending": "未执行"][state]
        let numbers = speech?.sourceNumbers ?? (turn.agentVersion == 1 ? [] : turn.sources?.compactMap(\.number) ?? [])
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Image("ShelfLogo").resizable().scaledToFit().frame(width: 23, height: 23)
                Text(speech?.name ?? "阅读助理").font(.subheadline.bold()).foregroundStyle(ReadingStyle.accent)
                if speech?.phase == "response" { Text("回应").font(.caption) }
                Spacer()
                if let status { Text(status).font(.caption).foregroundStyle(ReadingStyle.muted) }
            }
            Text(AnswerView.linkedAnswer(speech?.text ?? turn.reply)).textSelection(.enabled).lineSpacing(5)
                .environment(\.openURL, OpenURLAction { url in
                    guard url.scheme == "reading-source", let number = Int(url.lastPathComponent) else { return .discarded }
                    resolve(turn, speech: speech, number: number)
                    return .handled
                })
            ForEach(numbers, id: \.self) { number in
                let title = turn.sources?.first { $0.number == number }?.title ?? "原文"
                Button { resolve(turn, speech: speech, number: number) } label: {
                    Label("引用 [\(number)] · " + title, systemImage: "arrow.up.left").font(.footnote)
                }.disabled(resolving)
            }
            if session?.canRetry(turn, speech) == true {
                Button("重试这条回复", systemImage: "arrow.clockwise") {
                    if turn.webRequested == true { retryWeb = (turn, speech) }
                    else { send(.retry(turn, speech, web: false)) }
                }.disabled(work != nil || progress != nil || roster == nil)
            }
        }
    }

    @ViewBuilder private func archive(_ current: Session) -> some View {
        if current.proposal?.state == "offered" {
            if let turns = current.reviewTurns {
                Button("提炼观点 · 核对至第 \(turns.count) 轮", systemImage: "text.badge.checkmark") {
                    review = current
                }.frame(minHeight: 44)
            } else {
                Text("暂时无法核对提炼范围，请刷新讨论。").font(.footnote)
            }
        } else {
            if current.proposal?.state == "approved" {
                VStack(alignment: .leading, spacing: 8) {
                    Text("提炼任务已交给 Mac。生成后，可在「我的创作」里选择「围绕观点写作」。")
                        .font(.footnote).foregroundStyle(ReadingStyle.muted)
                    Button("打开我的创作", systemImage: "square.and.pencil") { writing = true }
                }
            }
            if current.proposal?.state != "approved" || current.proposal?.through != current.turns.last?.id {
                Button("提炼观点", systemImage: "text.badge.plus") {
                    decide("正在核对提炼范围…") {
                        let proposal = try await client.propose(current.id)
                        session = proposal
                        review = proposal
                    }
                }.frame(minHeight: 44)
            }
        }
    }

    @MainActor private func decide(_ label: String, perform: @escaping @MainActor () async throws -> Void) {
        guard work == nil, progress == nil else { return }
        progress = label
        error = nil
        Task {
            defer { progress = nil }
            do { try await perform() }
            catch { self.error = error.localizedDescription + " 请刷新讨论后核对。" }
        }
    }

    private var composer: some View {
        VStack(spacing: 6) {
            Divider()
            HStack {
                if let roster { partnerSelector(roster) }
                Spacer()
                Button("质量标注", systemImage: "tag") { marking = session }
                    .labelStyle(.iconOnly).frame(width: 44, height: 44)
                    .disabled(session?.rateable.isEmpty != false)
                Button("刷新讨论", systemImage: "arrow.clockwise") { Task { await refresh() } }
                    .labelStyle(.iconOnly).frame(width: 44, height: 44)
            }.font(.subheadline)
            if session?.rateable.isEmpty != false {
                Text("有完整回复或生成失败的发言后，可打开质量标注。").font(.caption).foregroundStyle(ReadingStyle.muted)
            }
            if roster != nil {
                HStack(alignment: .bottom) {
                    TextField(passage == nil ? "继续讨论…" : "就这段原文提问…", text: $question, axis: .vertical)
                        .lineLimit(1...5).focused($editing).padding(12)
                        .background(ReadingStyle.paper, in: RoundedRectangle(cornerRadius: 15))
                        .overlay(RoundedRectangle(cornerRadius: 15).strokeBorder(ReadingStyle.rule))
                    Button { send() } label: {
                        ReadingStyle.icon("send", size: 21).frame(width: 44, height: 44)
                            .background(ready ? ReadingStyle.accent : ReadingStyle.wash, in: Circle())
                            .foregroundStyle(ready ? ReadingStyle.onAccent : ReadingStyle.muted)
                    }.disabled(!ready).accessibilityLabel("发送问题")
                }
            }
        }
        .padding(.horizontal, 16).padding(.bottom, 10)
        .background(ReadingStyle.surface)
        .disabled(work != nil || progress != nil)
    }

    private var ready: Bool {
        !partners.isEmpty && !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            session?.turns.last?.state != "streaming"
    }

    private func partnerSelector(_ roster: SharedDiscussion.Roster) -> some View {
        let names = partners.compactMap { id in roster.profiles.first { $0.id == id }?.name }
        return HStack {
            Menu {
                Section("切换伙伴") {
                    ForEach(roster.profiles) { profile in
                        Button { partners = [profile.id]; exchange = false } label: {
                            Text(profile.name)
                            Text(profile.description)
                        }
                    }
                }
                Section("邀请或移除伙伴") {
                    ForEach(roster.profiles) { profile in
                        Button {
                            if partners.contains(profile.id) { partners.removeAll { $0 == profile.id } }
                            else { partners.append(profile.id) }
                            exchange = false
                        } label: {
                            Label(profile.name, systemImage: partners.contains(profile.id) ? "checkmark" : "plus")
                        }.disabled(partners == [profile.id])
                    }
                }
            } label: { Label(names.isEmpty ? "选择伙伴" : names.joined(separator: "、"), systemImage: "at").lineLimit(1) }
            if partners.count == 2 {
                Toggle("互相回应", isOn: $exchange).toggleStyle(.button).font(.footnote).fixedSize()
            }
            if partners.count > 1 {
                Text("最多 \(exchange ? 4 : names.count) 条").font(.caption).foregroundStyle(ReadingStyle.muted).fixedSize()
            }
        }
    }

    @MainActor private func refresh() async {
        guard work == nil, progress == nil else { return }
        progress = "正在打开讨论…"
        offerID = nil
        error = nil
        defer { progress = nil }
        do {
            let choices = try await client.companions()
            if let id = session?.id ?? initialID { session = try await client.open(id) }
            roster = choices
            partners = choices.restoredPartner(session)
            exchange = false
        } catch {
            roster = nil
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    @MainActor private func resolve(_ turn: Turn, speech: Speech?, number: Int) {
        guard let session, !resolving else { return }
        if turn.agentVersion == 1, let speech, speech.sourceNumbers?.contains(number) == true {
            resolving = true
            Task {
                defer { resolving = false }
                do { source = try await client.citation(session.id, turn: turn, speech: speech, number: number) }
                catch { self.error = error.localizedDescription }
            }
        } else if turn.agentVersion != 1, let stored = turn.sources?.first(where: { $0.number == number }) {
            source = stored
        } else { error = "该引用已无法核实。" }
    }

    @MainActor private func send(_ submission: Submission = .question) {
        guard work == nil, progress == nil, let roster else { return }
        if case .question = submission, !ready { return }
        if case .accept = submission, offerID == nil || offerID != session?.turns.last?.id { return }
        offerID = nil
        editing = false
        error = nil
        progress = "伙伴正在回复…"
        work = Task {
            defer { work = nil; progress = nil }
            do {
                // Defer creating a new record until the reader actually submits a question.
                if case .question = submission, session == nil {
                    let saved = try await client.create(makeAnchor())
                    session = saved
                    created(saved.id)
                }
                guard let current = session else { throw PersonalRAGError.invalid }
                let result = try await client.watch(current.id, update: { snapshot in
                    session = snapshot
                }) { [question, partners, exchange] in
                    switch submission {
                    case .retry(let turn, let speech, let web):
                        return try await client.retry(current, turn: turn, speech: speech, allowWeb: web)
                    case .accept(let query):
                        return try await client.accept(current, query: query)
                    case .question:
                        return try await client.ask(current.id, question: question, partners: partners, exchange: exchange)
                    }
                }
                if case .question = submission { question = "" }
                session = result
                if let last = result.turns.last, last.suggestion != nil { offerID = last.id }
                partners = roster.restoredPartner(result)
                exchange = false
            } catch {
                // The server may have committed the turn before disconnection. A read-only
                // refresh reveals the durable result without issuing another generation.
                self.error = Task.isCancelled ? "已停止等待。刷新讨论可查看已保存的部分。" :
                    error.localizedDescription + " 请先刷新讨论，核对是否已保存。"
            }
        }
    }
}

private struct SharedSuggestion: View {
    let suggestion: SharedDiscussion.Suggestion
    let roster: SharedDiscussion.Roster
    let accept: (String?) -> Void
    let decline: () -> Void
    @State private var edited: String?

    var body: some View {
        let web = suggestion.kind == "web"
        let words = edited ?? suggestion.query ?? ""
        VStack(alignment: .leading, spacing: 10) {
            Text(suggestion.reason).font(.subheadline)
            if web {
                Text("发给 DeepSeek 的公开搜索词，可修改").font(.caption)
                TextField("公开搜索词", text: Binding(get: { words }, set: { edited = $0 }), axis: .vertical)
                    .lineLimit(1...5).textFieldStyle(.roundedBorder)
                Button("同意本轮联网查证") { accept(words) }
                    .disabled(!(1...128).contains(words.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count))
            } else if suggestion.kind == "invite", let partner = roster.profiles.first(where: { $0.id == suggestion.partnerId }) {
                Button("请\(partner.name)回应一次") { accept(nil) }
            }
            Button(web ? "不联网" : "先不请", action: decline)
        }
        .buttonStyle(.bordered)
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 14))
    }
}

private struct SharedArchiveReview: View {
    let snapshot: SharedDiscussion.Session
    let decide: (Bool) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                if let turns = snapshot.reviewTurns, let proposal = snapshot.proposal, let title = snapshot.documentTitle {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        Text(title).font(ReadingStyle.heading(22))
                        Text(turns.count == 1 ? "第 1 轮" : "第 1 至第 \(turns.count) 轮").font(.headline)
                        Text("同意后，Mac 会用所配模型根据下列讨论和可归档的引用信息提炼观点。之后的问答不在本次范围内。")
                        Text("观点写入私人知识库「\(proposal.folder)」，获批讨论存入本书的「讨论」目录。")
                        if !snapshot.anchor.text.isEmpty {
                            Text("原文选段").font(.headline)
                            Text(snapshot.anchor.text).font(.body.italic())
                        }
                        ForEach(turns.indices, id: \.self) { index in
                            Divider()
                            Text("第 \(index + 1) 轮").font(.headline)
                            Text(turns[index].question).padding(12).background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 10))
                            Text(turns[index].reply.isEmpty ? "没有保存的回复。" : turns[index].reply)
                        }
                        Divider()
                        if !proposal.enabled { Text("请先在 Mac 上启用知识库同步。").font(.footnote) }
                        Button("同意提炼并归档") { decide(true) }.buttonStyle(ReadingAction()).disabled(!proposal.enabled)
                        Button("这次不提炼") { decide(false) }.frame(minHeight: 44)
                    }
                    .textSelection(.enabled).padding(20)
                }
            }
            .background(ReadingStyle.paper).foregroundStyle(ReadingStyle.ink)
            .navigationTitle("核对提炼范围").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("返回讨论") { dismiss() } } }
        }
    }
}
