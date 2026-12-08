using LinqToDB;
using LinqToDB.Data;
using PetBox.Core.Data;
using PetBox.Tasks.Contract;

namespace PetBox.Tasks.Data;

// CRUD over `observation_dedup_pending` / `observation_dedup_lease` (M029) — the durable half of
// the observation dedupe guard (work chore-dedupe-off-write). Same shape and same reason as
// ObservationSignalStore: it lives in the project's tasks file, next to plan_nodes, reached
// through IScopedDbFactory<TasksDb>, and PetBox.Web sees it only through ITasksService doors.
//
// The store deliberately holds NO policy: how many attempts are allowed, how long the backoff is,
// how big a batch and how long a lease lives are the caller's options, passed in per call. That
// keeps the sweep's schedule in one readable place (ObservationDedupOptions) instead of split
// between a config file and a data class.
public interface IObservationDedupQueueStore
{
	// Queue freshly created nodes. INSERT OR REPLACE: re-enqueuing the same node replaces its
	// entry (a fresh write of the same NodeId is impossible, so this is idempotence, not a fork).
	Task EnqueueAsync(string projectKey, string board, IReadOnlyList<ObservationDedupPendingInput> nodes,
		string? sessionId, DateTime now, CancellationToken ct = default);

	// EVERY queued row for the project, unordered beyond the enqueue time. The table is bounded by
	// the writes that found no exact twin since the last sweep, so a full scan is the right cost
	// class here (same reasoning as ObservationSignalStore.GetAllAsync) — and it keeps the
	// "not due yet" comparison in C# instead of depending on how SQLite compares two stored
	// timestamps.
	Task<IReadOnlyList<ObservationDedupPendingRow>> ListAsync(string projectKey, CancellationToken ct = default);

	Task ClearAsync(string projectKey, string nodeId, CancellationToken ct = default);

	// Stamp a failed attempt: the new attempt count, when it may be retried, and why it failed.
	Task RecordAttemptAsync(string projectKey, string nodeId, int attempts, DateTime nextAttemptAt, string? lastError, CancellationToken ct = default);

	// Take the per-project sweep lease. TRUE only for the caller that won the conditional UPDATE
	// (or seeded a free row); a live lease held by somebody else answers FALSE.
	Task<bool> TryAcquireLeaseAsync(string projectKey, string owner, DateTime now, TimeSpan ttl, CancellationToken ct = default);

	// Give the lease back — but only if this owner still holds it (a lease that already expired
	// and was taken by another sweep must not be released out from under it).
	Task ReleaseLeaseAsync(string projectKey, string owner, CancellationToken ct = default);
}

public sealed class ObservationDedupQueueStore(IScopedDbFactory<TasksDb> factory) : IObservationDedupQueueStore
{
	const string LeaseId = "sweep";

	public async Task EnqueueAsync(string projectKey, string board, IReadOnlyList<ObservationDedupPendingInput> nodes,
		string? sessionId, DateTime now, CancellationToken ct = default)
	{
		if (nodes.Count == 0) return;
		using var ctx = factory.NewEnsuredConnection(projectKey);
		var sid = string.IsNullOrWhiteSpace(sessionId) ? null : sessionId.Trim();
		foreach (var n in nodes)
			await ctx.InsertOrReplaceAsync(new ObservationDedupPendingRow
			{
				NodeId = n.NodeId,
				Board = board,
				NodeKey = n.NodeKey,
				EnqueuedVersion = n.Version,
				EnqueuedStatus = n.Status,
				ExcludeNodeId = n.ExcludeNodeId,
				SessionId = sid,
				Attempts = 0,
				EnqueuedAt = now,
				// Due immediately: the first sweep after the write is the check.
				NextAttemptAt = now,
			}, token: ct);
	}

	public async Task<IReadOnlyList<ObservationDedupPendingRow>> ListAsync(string projectKey, CancellationToken ct = default)
	{
		using var ctx = factory.NewEnsuredConnection(projectKey);
		return await ctx.GetTable<ObservationDedupPendingRow>().ToListAsync(ct);
	}

	public async Task ClearAsync(string projectKey, string nodeId, CancellationToken ct = default)
	{
		using var ctx = factory.NewEnsuredConnection(projectKey);
		await ctx.GetTable<ObservationDedupPendingRow>().Where(p => p.NodeId == nodeId).DeleteAsync(ct);
	}

	public async Task RecordAttemptAsync(string projectKey, string nodeId, int attempts, DateTime nextAttemptAt, string? lastError, CancellationToken ct = default)
	{
		using var ctx = factory.NewEnsuredConnection(projectKey);
		await ctx.GetTable<ObservationDedupPendingRow>()
			.Where(p => p.NodeId == nodeId)
			.Set(p => p.Attempts, attempts)
			.Set(p => p.NextAttemptAt, nextAttemptAt)
			.Set(p => p.LastError, lastError)
			.UpdateAsync(ct);
	}

	public async Task<bool> TryAcquireLeaseAsync(string projectKey, string owner, DateTime now, TimeSpan ttl, CancellationToken ct = default)
	{
		using var ctx = factory.NewEnsuredConnection(projectKey);
		var nowUnix = new DateTimeOffset(DateTime.SpecifyKind(now, DateTimeKind.Utc)).ToUnixTimeSeconds();
		var expires = nowUnix + Math.Max(1, (long)ttl.TotalSeconds);

		// Seed the single row if the project never swept — INSERT OR IGNORE is atomic in SQLite, so
		// two sweeps racing here cannot both insert it. A freshly seeded row is FREE (ExpiresAtUnix
		// 0), so the CAS below is what decides who takes it, in both cases alike.
		await ctx.ExecuteAsync(
			"INSERT OR IGNORE INTO observation_dedup_lease (Id, Owner, ExpiresAtUnix) VALUES (@id, NULL, 0)",
			new DataParameter("id", LeaseId));

		// The CAS: only a free-or-expired row is taken. ExpiresAtUnix being an integer keeps this
		// a numeric comparison — no timestamp format is agreed on anywhere.
		var taken = await ctx.GetTable<ObservationDedupLeaseRow>()
			.Where(l => l.Id == LeaseId && l.ExpiresAtUnix <= nowUnix)
			.Set(l => l.Owner, owner)
			.Set(l => l.ExpiresAtUnix, expires)
			.UpdateAsync(ct);
		return taken == 1;
	}

	public async Task ReleaseLeaseAsync(string projectKey, string owner, CancellationToken ct = default)
	{
		using var ctx = factory.NewEnsuredConnection(projectKey);
		await ctx.GetTable<ObservationDedupLeaseRow>()
			.Where(l => l.Id == LeaseId && l.Owner == owner)
			.Set(l => l.ExpiresAtUnix, 0L)
			.Set(l => l.Owner, (string?)null)
			.UpdateAsync(ct);
	}
}
