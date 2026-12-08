namespace PetBox.Tasks.Contract;

// One node the write path CREATED and wants the background dedupe sweep to look at later
// (work chore-dedupe-off-write). `Version`/`Status` are the node's revision AT ENQUEUE — they
// become the CAS baseline and the "has anybody touched it since?" test, so a queue entry can
// never act on a node a human or the engine has since edited.
public sealed record ObservationDedupPendingInput(string NodeKey, string NodeId, long Version, string Status, string? ExcludeNodeId = null);

// One queued node as the sweep reads it back. `ExcludeNodeId` is the `corrects` target the write
// named (a refutation must never fold onto the claim it refutes); null in the ordinary case.
public sealed record ObservationDedupPendingView(
	string NodeId, string Board, string NodeKey, long EnqueuedVersion, string EnqueuedStatus,
	string? ExcludeNodeId = null, string? SessionId = null, int Attempts = 0,
	DateTime EnqueuedAt = default, DateTime NextAttemptAt = default);

// The vocabulary of ITasksService.MergeObservationDedupAsync's answer — a string, not an enum,
// so it lands in a structured log field without a ToString() conversion at the call site.
public static class ObservationMergeResults
{
	// The pending node was soft-deleted and its recurrence/provenance folded onto the canonical.
	public const string Merged = "merged";
	// The node is not the revision that was enqueued (a human or the engine edited it) — nothing
	// was touched, and the queue entry is cleared.
	public const string NodeChanged = "node-changed";
	// The node is gone (already soft-deleted, or its board no longer holds it) — nothing to do.
	public const string NodeGone = "node-gone";
	// The candidate the judge named vanished between the probe and the merge — ask again later
	// rather than merging onto something else. "Later" is literal: the sweep KEEPS the queue entry
	// and re-tries it on the ordinary bounded backoff schedule, so the node is not silently
	// abandoned unchecked (the bug this constant's caller used to have: it cleared the entry).
	public const string CanonicalGone = "canonical-gone";
	// No recurrence store is wired (a TasksService built without IObservationSignalStore): the
	// merge cannot move a counter, so it is refused rather than half-done.
	public const string Unavailable = "unavailable";
}

// What MergeObservationDedupAsync actually did: the vocabulary word above, plus the canonical it
// landed on and that node's recurrence count afterwards (0 when nothing merged), so the sweep can
// log the outcome without a second read.
public sealed record ObservationMergeView(string Result, string? CanonicalKey = null, string? CanonicalNodeId = null, long CanonicalRecurrenceCount = 0);
