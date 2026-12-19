using LinqToDB;
using PetBox.Core.Data;
using PetBox.Core.Models;
using PetBox.Core.Settings;
using PetBox.LlmRouter.Contract;
using PetBox.Memory.Contract;
using PetBox.Memory.Data;
using PetBox.Memory.Services;
using PetBox.Sessions.Contract;
using PetBox.Sessions.Data;
using PetBox.Sessions.Services;
using PetBox.Web.Search;

namespace PetBox.Tests.Sessions;

// card wire-diagnostics §14: the owner must be able to see WHY a session has no digest —
// not yet reached / model refusal / dead-letter / too little text — from the existing session
// read surface (session_get's `digest` field). SessionDigestStatusService derives that verdict
// from state the job ALREADY writes (the digest entry, search_cursor, search_deadletter),
// adds no table and no migration, and is strictly read-only.
public sealed class SessionDigestStatusTests : IDisposable
{
	const string Proj = "proj";
	// No quiet period in tests: a just-written session is immediately eligible for the job.
	static readonly TimeSpan NoQuiet = TimeSpan.FromMinutes(-5);

	readonly string _dir;
	readonly PetBoxDb _db;
	readonly ScopedDbFactory<SessionsDb> _sessionsFactory;
	readonly ScopedDbFactory<MemoryDb> _memoryFactory;
	readonly SessionService _sessions;
	readonly MemoryService _memory;

	public SessionDigestStatusTests()
	{
		_dir = Path.Combine(Path.GetTempPath(), "petbox-digeststatus-" + Guid.NewGuid().ToString("N"));
		Directory.CreateDirectory(_dir);
		var cs = $"Data Source={Path.Combine(_dir, "petbox.db")}";
		TestSchema.Core(cs);
		_db = new PetBoxDb(PetBoxDb.CreateOptions(cs));
		_db.Insert(new Project { Key = Proj, WorkspaceKey = "ws", Name = "P", Description = "" });
		_sessionsFactory = new ScopedDbFactory<SessionsDb>(Path.Combine(_dir, "sessions"), Scope.Project,
			c => new SessionsDb(SessionsDb.CreateOptions(c)), TestSchema.Sessions);
		_memoryFactory = new ScopedDbFactory<MemoryDb>(Path.Combine(_dir, "memory"), Scope.Project,
			c => new MemoryDb(MemoryDb.CreateOptions(c)), TestSchema.Memory);
		_sessions = new SessionService(new SessionStore(_sessionsFactory));
		_memory = new MemoryService(new MemoryStore(_db.Factory(), _memoryFactory), llm: null);
	}

	public void Dispose()
	{
		_db.Dispose();
		_sessionsFactory.DisposeAsync().AsTask().GetAwaiter().GetResult();
		_memoryFactory.DisposeAsync().AsTask().GetAwaiter().GetResult();
		TestDirs.CleanupOrDefer(_dir);
	}

	const string Big1 = "we investigated the flaky config resolver test and reproduced it locally";
	const string Big2 = "then we shipped the fix to ci.512 and confirmed the smoke run passed";

	static SessionMessageInput[] Msgs(params string[] contents) =>
		contents.Select(c => new SessionMessageInput("user", c)).ToArray();

	SessionDigestJob Job(ILlmClient? llm, TimeSpan? quiet = null) =>
		new(_sessionsFactory, new ProjectCatalog(_db.Factory()), _sessions, _memory, llm,
			quietPeriod: quiet ?? NoQuiet, budget: null);

	SessionDigestStatusService Status(TimeSpan? quiet = null) =>
		new(_sessionsFactory, _memory, quiet ?? NoQuiet);

	async Task<SessionDigestStatus> DescribeAsync(string sessionId, TimeSpan? quiet = null)
	{
		var snapshot = (await _sessions.GetAsync(Proj, sessionId))!;
		return await Status(quiet).DescribeAsync(Proj, snapshot, CancellationToken.None);
	}

	[Fact]
	public async Task BeforeAnyPass_IsPending_AndTheReadNeverCreatesTheDigestStore()
	{
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.Pending);
		st.Cursor.Should().Be(0);
		st.Version.Should().Be(1);
		st.Attempts.Should().Be(0);
		st.DeadLettered.Should().BeFalse();
		st.Detail.Should().Contain("queued");
		// Read-only contract: a session_get must not materialize the digest store as a side effect.
		(await _memory.StoreExistsAsync(Proj, SessionDigestJob.Store)).Should().BeFalse();
	}

	[Fact]
	public async Task FreshSession_UnderTheRealQuietPeriod_IsWaitingForQuiet()
	{
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));

		var st = await DescribeAsync("s1", SessionDigestJob.DefaultQuietPeriod);

		st.State.Should().Be(SessionDigestStatus.WaitingForQuiet);
		st.Detail.Should().Contain("silence");
	}

	[Fact]
	public async Task AfterTheDigestIsWritten_IsReady()
	{
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1, Big2));
		var chat = new ChatFake { NextText = "Сессия про фикс config resolver\n- fixed the flaky test" };
		(await Job(chat).DrainAllAsync(CancellationToken.None)).Should().Be(1);

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.Ready);
		st.Cursor.Should().Be(2);
		st.Version.Should().Be(2);
		st.Attempts.Should().Be(0);
		st.Detail.Should().Contain("covers all 2 message(s)");
	}

	[Fact]
	public async Task DigestLaggingANewerTail_IsPending_WithACursorThatCoversOnlyTheOlderPart()
	{
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));
		var chat = new ChatFake { NextText = "Сессия про фикс config resolver\n- fixed the flaky test" };
		await Job(chat).DrainAllAsync(CancellationToken.None);
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1, Big2));

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.Pending);
		st.Cursor.Should().Be(1);
		st.Version.Should().Be(2);
		st.Detail.Should().Contain("1 newer message(s)");
	}

	[Fact]
	public async Task TooLittleText_IsTooShort_NotAnErrorAndNotDeadLettered()
	{
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs("ok"));
		var chat = new ChatFake();
		(await Job(chat).DrainAllAsync(CancellationToken.None)).Should().Be(0);

		var st = await DescribeAsync("s1");

		chat.Prompts.Should().BeEmpty("the substantiality floor skips the LLM entirely");
		st.State.Should().Be(SessionDigestStatus.TooShort);
		st.Detail.Should().Contain(SessionDigestJob.MinDistillChars.ToString());
		st.Cursor.Should().Be(1);
		st.Version.Should().Be(1);
		st.DeadLettered.Should().BeFalse();
	}

	[Fact]
	public async Task ModelRefusal_IsRefused_NotRetrying_TheCursorMovedPastTheRejectedText()
	{
		// The refusal path ADVANCES the cursor past the rejected delta (AdvanceCursorAsync): those
		// messages are never re-distilled, so nothing is queued and only a new message asks again.
		// Reporting this as "retrying" would promise a digest that is not coming.
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));
		var chat = new ChatFake { NextText = "No content to digest." };
		(await Job(chat).DrainAllAsync(CancellationToken.None)).Should().Be(0);

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.Refused);
		st.Attempts.Should().Be(1);
		st.MaxAttempts.Should().Be(SessionDigestJob.MaxAttempts);
		st.DeadLettered.Should().BeFalse();
		st.Cursor.Should().Be(1);   // moved past the refused message
		st.Version.Should().Be(1);
		st.Detail.Should().Contain("refused");
		st.Detail.Should().Contain("NOT retried");
		st.Detail.Should().Contain("new message");
	}

	[Fact]
	public async Task EmptyAnswer_OnANewSession_IsRetrying_TheCursorIsHeld()
	{
		// The empty-answer branch is a broken RESPONSE, not broken input: the cursor is HELD and
		// the same delta is re-asked next tick — genuinely retrying.
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));
		var chat = new ChatFake { NextText = "   " };
		(await Job(chat).DrainAllAsync(CancellationToken.None)).Should().Be(0);

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.Retrying);
		st.Attempts.Should().Be(1);
		st.Cursor.Should().Be(0);   // held — the delta will be sent again
		st.Version.Should().Be(1);
		st.Detail.Should().Contain("will be sent again");
		st.Detail.Should().Contain("no digest written yet");
	}

	[Fact]
	public async Task EmptyAnswer_OverAnOlderDigest_IsRetrying_AndNamesTheDigestThatRemains()
	{
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));
		var chat = new ChatFake { NextText = "Сессия про фикс config resolver\n- fixed the flaky test" };
		await Job(chat).DrainAllAsync(CancellationToken.None);
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1, Big2));
		chat.NextText = "   "; // the newer tail gets an empty answer → cursor held at 1, entry kept
		(await Job(chat).DrainAllAsync(CancellationToken.None)).Should().Be(0);

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.Retrying);
		st.Cursor.Should().Be(1);
		st.Version.Should().Be(2);
		st.Attempts.Should().Be(1);
		st.Detail.Should().Contain("older digest remains covering messages 1..1");
		st.Detail.Should().Contain("1 message(s) after the cursor");
	}

	[Fact]
	public async Task NoDigest_WhenTheEntryIsGoneAndTheCursorIsAtTheEnd()
	{
		// Cursor at the last message + substantial text + no failures + no entry: the text was
		// processed and nothing was kept (the entry was deleted / junk cleaned) — nothing queued.
		await _sessions.UpsertAsync(Proj, "s1", "claude-code", Msgs(Big1));
		var chat = new ChatFake { NextText = "Сессия про фикс config resolver\n- fixed the flaky test" };
		(await Job(chat).DrainAllAsync(CancellationToken.None)).Should().Be(1);
		var entry = (await _memory.GetAsync(Proj, SessionDigestJob.Store, "s1"))!;
		await _memory.UpsertAsync(Proj, SessionDigestJob.Store, [], [new MemoryDelete("s1", entry.Version)], ct: CancellationToken.None);

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.NoDigest);
		st.Cursor.Should().Be(1);
		st.Version.Should().Be(1);
		st.Attempts.Should().Be(0);
		st.Detail.Should().Contain("no digest entry");
		st.Detail.Should().Contain("entry was deleted");
	}

	[Fact]
	public async Task RepeatedRefusals_AreDeadLettered_WithTheFullBudgetSpent()
	{
		var chat = new ChatFake { NextText = "No content to digest." };
		var job = Job(chat);
		for (var i = 1; i <= SessionDigestJob.MaxAttempts; i++)
		{
			await _sessions.UpsertAsync(Proj, "s1", "claude-code",
				Msgs(Enumerable.Range(1, i).Select(n => $"{n}: {Big1}").ToArray()));
			await job.DrainAllAsync(CancellationToken.None);
		}

		var st = await DescribeAsync("s1");

		st.State.Should().Be(SessionDigestStatus.DeadLetteredState);
		st.Attempts.Should().Be(SessionDigestJob.MaxAttempts);
		st.DeadLettered.Should().BeTrue();
		st.Detail.Should().Contain("dead-lettered");
		st.Detail.Should().Contain("search_reindex");
	}

	sealed class ChatFake : ILlmClient
	{
		public List<string> Prompts { get; } = [];
		public string? NextText { get; set; }

		public Task<ChatResult> ChatAsync(string projectKey, ChatRequest request, CancellationToken ct = default)
		{
			Prompts.Add(request.Messages[^1].Content);
			var text = NextText ?? $"digest pass {Prompts.Count}\n- fact {Prompts.Count}";
			return Task.FromResult(new ChatResult(text, new ModelIdentity("fake-chat", 0),
				new ServedBy("fake", "fake-chat", 1, Degraded: false)));
		}

		public Task<bool> IsAvailableAsync(string projectKey, LlmCapability capability, CancellationToken ct = default) =>
			Task.FromResult(true);

		public Task<EmbedResult> EmbedAsync(string projectKey, EmbedRequest request, CancellationToken ct = default) =>
			throw new NotSupportedException();
		public Task<RerankResult> RerankAsync(string projectKey, RerankRequest request, CancellationToken ct = default) =>
			throw new NotSupportedException();
	}
}
