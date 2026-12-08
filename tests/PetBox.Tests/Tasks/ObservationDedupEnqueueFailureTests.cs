using System.Security.Claims;
using LinqToDB;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using LogLevel = Microsoft.Extensions.Logging.LogLevel;
using PetBox.Core.Data;
using PetBox.Core.Features;
using PetBox.Core.Models;
using PetBox.Core.Settings;
using PetBox.Tasks.Contract;
using PetBox.Tasks.Data;
using PetBox.Tasks.Services;
using PetBox.Web.Mcp;
using PetBox.Web.Mcp.Contract;
using PetBox.Web.Tasks;

namespace PetBox.Tests.Tasks;

// work chore-dedupe-off-write, review finding: tasks_upsert on the `observations` board CREATES the
// node and only then queues it for the off-write dedupe sweep — two transactions. A queue write that
// threw after the create had landed used to surface as an MCP error for a write that actually
// happened, which invites the caller to retry and fork exactly the twin the guard exists to prevent.
// The enqueue is now non-fatal, and the semantic check it owed is made DISCOVERABLE: the node stays
// created and unqueued (that part cannot be undone without a transaction we deliberately did not
// add), and a warning names project/board/key so the debt can be re-queued by hand.
public sealed class ObservationDedupEnqueueFailureTests : IDisposable
{
	const string Proj = "proj";
	const string Title = "Flaky retry in the payment webhook";
	const string Body = "Saw a 3rd retry loop on the payment webhook under load.";

	readonly string _dir;
	readonly PetBoxDb _db;
	readonly ScopedDbFactory<TasksDb> _factory;
	readonly TasksService _tasks;
	readonly EnqueueThrowsStore _queue;
	readonly IHttpContextAccessor _http;
	readonly CapturingLoggerFactory _logFactory = new();

	public ObservationDedupEnqueueFailureTests()
	{
		_dir = Path.Combine(Path.GetTempPath(), "petbox-dedup-enqueue-failure-" + Guid.NewGuid().ToString("N"));
		Directory.CreateDirectory(_dir);
		var cs = $"Data Source={Path.Combine(_dir, "petbox.db")}";
		TestSchema.Core(cs);
		_db = new PetBoxDb(PetBoxDb.CreateOptions(cs));
		_db.Insert(new Project { Key = Proj, WorkspaceKey = "ws", Name = "P", Description = "" });
		_factory = new ScopedDbFactory<TasksDb>(Path.Combine(_dir, "tasks"), Scope.Project,
			c => new TasksDb(TasksDb.CreateOptions(c)), TestSchema.Tasks);

		// The real store, wrapped by a double whose ENQUEUE throws and whose every other door
		// delegates — so the write path runs for real, including the exact-text pass before it.
		_queue = new EnqueueThrowsStore(new ObservationDedupQueueStore(_factory));
		var signals = new ObservationSignalStore(_factory);
		_tasks = new TasksService(new TaskBoardStore(_db.Factory(), _factory), new RelationStore(_factory),
			new TagStore(_factory), new CommentService(_factory), observationSignals: signals,
			observationDedupQueue: _queue);
		_tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld).GetAwaiter().GetResult();
		_http = Http(_tasks);
	}

	public void Dispose()
	{
		_db.Dispose();
		_factory.DisposeAsync().AsTask().GetAwaiter().GetResult();
		TestDirs.CleanupOrDefer(_dir);
	}

	[Fact]
	public async Task Create_EnqueueThrowsAfterTheCommit_TheCallStillSucceeds_AndTheLostDebtIsNamed()
	{
		var result = await TasksTools.UpsertAsync(_http, Flags(), _tasks, Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-1", Version = 0, Title = Title, Body = Body }]);

		// The create LANDED and the caller is told so — not an MCP error for a write that happened.
		result.Applied.Should().BeTrue();
		result.Inserted.Should().Be(1);
		result.Added.Should().ContainSingle().Which.Key.Should().Be("obs-1");
		(await _tasks.GetAsync(Proj, SystemBoards.Observations)).Nodes.Should().ContainSingle().Which.Key.Should().Be("obs-1");

		// The enqueue really was attempted and really did fail: this is the path under test, not an
		// enqueue that never ran.
		_queue.EnqueueCalls.Should().Be(1);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty(
			"the queue entry IS the lost debt — this asserts the failure is real, not that it is acceptable");

		// ...and that debt is discoverable, because the warning names WHERE it was lost.
		var warning = _logFactory.Entries.Should().ContainSingle(l => l.Level == LogLevel.Warning).Subject;
		warning.Message.Should().Contain("enqueue failed");
		warning.Message.Should().Contain(Proj, "the project is what makes the row findable");
		warning.Message.Should().Contain(SystemBoards.Observations);
		warning.Message.Should().Contain("obs-1", "the KEY is the unit an operator re-queues by");
		warning.Error.Should().BeOfType<InvalidOperationException>("the cause travels with the warning");
	}

	IHttpContextAccessor Http(ITasksService tasks)
	{
		var id = new ClaimsIdentity([new Claim("project", Proj), new Claim("scopes", "tasks:write")], "test");
		var services = new ServiceCollection()
			.AddSingleton<IProjectCatalog>(TestProjectCatalog.Instance)
			.AddSingleton<IObservationDedupService>(new ObservationDedupService(tasks))
			.AddSingleton<ILoggerFactory>(_logFactory)
			.BuildServiceProvider();
		return new HttpContextAccessor
		{
			HttpContext = new DefaultHttpContext { RequestServices = services, User = new ClaimsPrincipal(id) },
		};
	}

	static FeatureFlags Flags() =>
		new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
		{
			["Features:Tasks"] = "true",
		}).Build());

	// IObservationDedupQueueStore with ONE door broken: enqueue. Everything else is the real store,
	// so the rest of the write path (and the exact-text pass in front of it) is genuinely exercised.
	sealed class EnqueueThrowsStore(IObservationDedupQueueStore inner) : IObservationDedupQueueStore
	{
		public int EnqueueCalls { get; private set; }

		public Task EnqueueAsync(string projectKey, string board, IReadOnlyList<ObservationDedupPendingInput> nodes,
			string? sessionId, DateTime now, CancellationToken ct = default)
		{
			EnqueueCalls++;
			throw new InvalidOperationException("queue file is locked");
		}

		public Task<IReadOnlyList<ObservationDedupPendingRow>> ListAsync(string projectKey, CancellationToken ct = default) =>
			inner.ListAsync(projectKey, ct);

		public Task ClearAsync(string projectKey, string nodeId, CancellationToken ct = default) =>
			inner.ClearAsync(projectKey, nodeId, ct);

		public Task<int> IncrementAttemptAsync(string projectKey, string nodeId, DateTime nextAttemptAt, string? lastError, CancellationToken ct = default) =>
			inner.IncrementAttemptAsync(projectKey, nodeId, nextAttemptAt, lastError, ct);

		public Task<bool> TryAcquireLeaseAsync(string projectKey, string owner, DateTime now, TimeSpan ttl, CancellationToken ct = default) =>
			inner.TryAcquireLeaseAsync(projectKey, owner, now, ttl, ct);

		public Task<bool> RenewLeaseAsync(string projectKey, string owner, DateTime now, TimeSpan ttl, CancellationToken ct = default) =>
			inner.RenewLeaseAsync(projectKey, owner, now, ttl, ct);

		public Task ReleaseLeaseAsync(string projectKey, string owner, CancellationToken ct = default) =>
			inner.ReleaseLeaseAsync(projectKey, owner, ct);
	}

	// The tool resolves its logger from the request's own DI scope (like IObservationDedupService),
	// so a capturing factory here is what sees the warning the caller never gets.
	sealed class CapturingLoggerFactory : ILoggerFactory
	{
		public List<(LogLevel Level, string Message, Exception? Error)> Entries { get; } = [];

		public ILogger CreateLogger(string categoryName) => new CapturingLogger(Entries);

		public void AddProvider(ILoggerProvider provider) { }

		public void Dispose() { }
	}

	sealed class CapturingLogger(List<(LogLevel Level, string Message, Exception? Error)> sink) : ILogger
	{
		public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

		public bool IsEnabled(LogLevel logLevel) => true;

		public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
			Func<TState, Exception?, string> formatter) =>
			sink.Add((logLevel, formatter(state, exception), exception));
	}
}
