using LinqToDB.Mapping;

namespace PetBox.Tasks.Data;

// Row shape for `observation_dedup_pending` (M029) — the durable queue the observation dedupe
// guard's semantic leg reads (work chore-dedupe-off-write). See that migration's header for what
// each column means and why the queue is a table of its own.
[Table("observation_dedup_pending")]
public sealed record ObservationDedupPendingRow
{
	[Column, PrimaryKey, NotNull] public string NodeId { get; init; } = string.Empty;
	[Column, NotNull] public string Board { get; init; } = string.Empty;
	[Column, NotNull] public string NodeKey { get; init; } = string.Empty;
	[Column, NotNull] public long EnqueuedVersion { get; init; }
	[Column, NotNull] public string EnqueuedStatus { get; init; } = string.Empty;
	[Column, Nullable] public string? ExcludeNodeId { get; init; }
	[Column, Nullable] public string? SessionId { get; init; }
	[Column, NotNull] public int Attempts { get; init; }
	[Column, NotNull] public DateTime EnqueuedAt { get; init; }
	[Column, NotNull] public DateTime NextAttemptAt { get; init; }
	[Column, Nullable] public string? LastError { get; init; }
}

// Output shape of the atomic attempt increment: `UPDATE ... SET Attempts = Attempts + 1 ...
// RETURNING Attempts` deserializes the NEW count into this (linq2db's UpdateWithOutput needs a
// record expression to project through, not a bare scalar). Never a table row — this is a
// statement result, so it carries no [Table] mapping.
public sealed record ObservationDedupAttemptStamp
{
	public int Attempts { get; init; }
}

// Row shape for `observation_dedup_lease` (M029): the per-project sweep lease. `ExpiresAtUnix` is
// deliberately an INTEGER (unix seconds, 0 = free) so claiming it is a numeric conditional UPDATE
// — a text-stored timestamp would make the CAS depend on two writers agreeing on a format.
[Table("observation_dedup_lease")]
public sealed record ObservationDedupLeaseRow
{
	[Column, PrimaryKey, NotNull] public string Id { get; init; } = string.Empty;
	[Column, Nullable] public string? Owner { get; init; }
	[Column, NotNull] public long ExpiresAtUnix { get; init; }
}
