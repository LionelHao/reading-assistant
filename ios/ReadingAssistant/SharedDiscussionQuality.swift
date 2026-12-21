import SwiftUI

struct SharedQuality: Decodable {
    struct Scope: Decodable { let round, replies: Int }
    struct Entry: Decodable {
        let target, rating, note: String
        let reasons: [String]
        let scope: Scope?
    }
    struct Target: Identifiable {
        let id, label, excerpt: String
        let round: Int
        let failed: Bool
    }
    let revision: Int
    let ratings, singleReasons, overallReasons: [String]
    let entries: [Entry]

    func entry(_ id: String) -> Entry? { entries.first { $0.target == id } }

    func command(_ target: Target, rows: [Target], rating: String, reasons: Set<String>,
                 note: String, remove: Bool) throws -> [String: Any] {
        var result: [String: Any] = ["revision": revision, "target": target.id, "type": remove ? "remove" : "save"]
        if remove { return result }
        guard ratings.contains(rating), note.utf16.count <= 300 else { throw ReadingError.message("请核对评价和字数。") }
        result["rating"] = rating
        result["reasons"] = reasons.sorted()
        result["note"] = note
        if target.id == "all" { result["range"] = rows.map(\.id) }
        return result
    }
}

extension SharedDiscussion.Session {
    // Follow replyRounds on Mac. Never count the combined transcript a second time.
    var rateable: [SharedQuality.Target] {
        var results: [SharedQuality.Target] = []
        for (index, turn) in turns.enumerated() {
            func append(_ id: String, _ name: String, _ text: String, _ state: String) {
                let failed = turn.state == "failed" && state == "failed"
                guard failed || state == "complete" && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                let label = "\(name) · 第 \(index + 1) 轮" + (failed ? " · 生成失败" : "")
                results.append(.init(id: id, label: label, excerpt: text, round: index + 1, failed: failed))
            }
            if let speeches = turn.speeches, !speeches.isEmpty {
                for speech in speeches {
                    let name = speech.name + (speech.phase == "response" ? " · 回应" : "")
                    append(turn.id + "/" + speech.id, name, speech.text, speech.state)
                }
            } else { append(turn.id, "阅读助理", turn.reply, turn.state) }
        }
        return results
    }
}

struct SharedQualityView: View {
    let client: SharedDiscussion
    let owner: SharedDiscussion.Session
    @Environment(\.dismiss) private var dismiss
    @State private var snapshot: SharedQuality?
    @State private var editing: SharedQuality.Target?
    @State private var excluded = Set<String>()
    @State private var error: String?

    var body: some View {
        let rows = owner.rateable
        NavigationStack {
            Group {
                if let snapshot, let last = rows.last {
                    List {
                        Section {
                            let whole = SharedQuality.Target(id: "all", label: "整场讨论",
                                excerpt: "截至第 \(last.round) 轮 · \(rows.count) 条回复",
                                round: last.round, failed: rows.contains(where: \.failed))
                            row(whole, snapshot)
                            if let scope = snapshot.entry("all")?.scope, scope.replies < rows.count {
                                Text("上次评至第 \(scope.round) 轮。改评后将包含新增的 \(rows.count - scope.replies) 条回复。")
                                    .font(.footnote)
                            }
                            NavigationLink("勾选预览 · 已标注 \(snapshot.entries.count) 处") {
                                preview(snapshot, rows)
                            }.disabled(snapshot.entries.isEmpty)
                        } footer: { Text("标注仅保存到 Mac，不参与提问和同步。") }
                        Section("单条回复") { ForEach(rows) { row($0, snapshot) } }
                    }
                    .sheet(item: $editing) { target in
                        SharedRatingEditor(target: target, snapshot: snapshot) { rating, reasons, note, remove in
                            let command = try snapshot.command(target, rows: rows, rating: rating, reasons: reasons,
                                                               note: note, remove: remove)
                            self.snapshot = try await client.quality(owner, command: command)
                            if remove { excluded.remove(target.id) }
                            editing = nil
                        }
                    }
                } else if let error { Text(error).padding() }
                else { ProgressView("正在读取 Mac 上的标注…") }
            }
            .navigationTitle("质量标注").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("关闭") { dismiss() } }
        }
        .task {
            do { snapshot = try await client.quality(owner) }
            catch { self.error = error.localizedDescription }
        }
    }

    private func row(_ target: SharedQuality.Target, _ snapshot: SharedQuality) -> some View {
        Button { editing = target } label: {
            VStack(alignment: .leading, spacing: 6) {
                Text(target.label).font(.subheadline.bold())
                Text(target.excerpt).lineLimit(3).foregroundStyle(.primary)
                Text(snapshot.entry(target.id).map { "✓ " + $0.rating + " · 修改" } ?? "添加标注").font(.footnote)
            }.multilineTextAlignment(.leading)
        }
    }

    private func preview(_ data: SharedQuality, _ rows: [SharedQuality.Target]) -> some View {
        List {
            Text("勾选仅影响预览。不会发送或修改 Mac 上的标注，不附原文和问答。").font(.footnote)
            ForEach(data.entries, id: \.target) { entry in
                let name = rows.first { $0.id == entry.target }?.label ?? "整场讨论"
                let included = !excluded.contains(entry.target)
                VStack(alignment: .leading, spacing: 6) {
                    Toggle(name, isOn: Binding(get: { !excluded.contains(entry.target) }, set: { value in
                        if value { excluded.remove(entry.target) } else { excluded.insert(entry.target) }
                    }))
                    if included {
                        if let scope = entry.scope { Text("截至第 \(scope.round) 轮 · \(scope.replies) 条回复").font(.caption) }
                        Text(([entry.rating] + entry.reasons).joined(separator: " · ")).font(.subheadline)
                        if !entry.note.isEmpty { Text(entry.note) }
                    }
                }
            }
        }.navigationTitle("反馈预览 · \(data.entries.count - excluded.count) 处")
    }
}

private struct SharedRatingEditor: View {
    let target: SharedQuality.Target
    let snapshot: SharedQuality
    let submit: (String, Set<String>, String, Bool) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var rating = ""
    @State private var reasons = Set<String>()
    @State private var note = ""
    @State private var busy = false
    @State private var error: String?
    @State private var removing = false
    @State private var discarding = false
    private var entry: SharedQuality.Entry? { snapshot.entry(target.id) }
    private var changed: Bool {
        rating != (entry?.rating ?? "") || reasons != Set(entry?.reasons ?? []) || note != (entry?.note ?? "")
    }

    var body: some View {
        let choices = (target.failed ? ["生成失败"] : []) + (target.id == "all" ? snapshot.overallReasons : snapshot.singleReasons)
        NavigationStack {
            Form {
                Text(target.excerpt.isEmpty ? "这次发言生成失败，没有可展示的回复。" : target.excerpt)
                Picker("评价", selection: $rating) {
                    Text("请选择").tag("")
                    ForEach(snapshot.ratings, id: \.self) { Text($0).tag($0) }
                }
                Section("原因 · 可多选") {
                    ForEach(choices, id: \.self) { reason in
                        Button {
                            if !reasons.insert(reason).inserted { reasons.remove(reason) }
                        } label: { Label(reason, systemImage: reasons.contains(reason) ? "checkmark.circle.fill" : "circle") }
                    }
                }
                Section("补充说明 · \(note.utf16.count)/300") {
                    TextField("可选", text: $note, axis: .vertical).lineLimit(2...6)
                }
                if let error { Text(error).foregroundStyle(.red) }
                if entry != nil { Button("移除标注", role: .destructive) { removing = true } }
            }
            .navigationTitle(target.label).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { if changed { discarding = true } else { dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { write(false) }.disabled(rating.isEmpty || note.utf16.count > 300)
                }
            }
            .disabled(busy)
            .confirmationDialog("只移除这份标注？", isPresented: $removing, titleVisibility: .visible) {
                Button("确认移除", role: .destructive) { write(true) }
            }
            .confirmationDialog("放弃尚未保存的修改？", isPresented: $discarding, titleVisibility: .visible) {
                Button("放弃修改", role: .destructive) { dismiss() }
            }
        }
        .interactiveDismissDisabled(busy || changed)
        .onAppear {
            rating = entry?.rating ?? ""
            reasons = Set(entry?.reasons ?? [])
            note = entry?.note ?? ""
        }
    }

    private func write(_ remove: Bool) {
        guard !busy else { return }
        busy = true
        Task {
            do { try await submit(rating, reasons, note, remove) }
            catch { self.error = error.localizedDescription + " 请关闭标注并刷新讨论后核对。" }
            busy = false
        }
    }
}
