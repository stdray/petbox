using FluentMigrator;

namespace PetBox.Tasks.Data.Migrations;

// The DURABLE half of the observation dedupe guard (work chore-dedupe-off-write): the semantic
// leg and its judge moved OFF the write path, so a create that found no EXACT normalized-text
// twin is queued here instead of being judged inline. Same file as the nodes it points at (one
// tasks file per project), same posture as observation_signal (M023) — its own table rather than
// columns on plan_nodes, because a queued node is a bookkeeping row, not a node attribute.
//
//   NodeId          — the node the write path CREATED (PK: one queue entry per node, so a
//                     re-enqueue replaces rather than forks).
//   Board / NodeKey — where to find it again; the key is for logs and the audit comment.
//   EnqueuedVersion — the node's board revision AT ENQUEUE. This is the CAS baseline AND the
//                     skip rule: Version is board-global and only moves when THIS node gets a new
//                     revision (TemporalStore nextVersion), so any human/engine edit since enqueue
//                     shows up as a mismatch and the sweep leaves the node alone.
//   EnqueuedStatus  — the status at enqueue, recorded next to it so "somebody moved it" is
//                     readable rather than inferred.
//   ExcludeNodeId   — the `corrects` target: a write that refutes an existing observation must
//                     never be folded onto the very node it contradicts, so that one candidate is
//                     kept out of the sweep's pool. Null for the ordinary case.
//   SessionId       — the write's session, folded onto the canonical node on a merge (provenance).
//   Attempts        — judge attempts spent; NextAttemptAt is the backoff schedule computed from it.
//   EnqueuedAt      — ordering key: the sweep takes pending nodes OLDEST FIRST.
//   NextAttemptAt   — not due before this instant (enqueue time, then exponential backoff).
//   LastError       — why the last attempt could not answer, for diagnosis. Never user-facing.
//
// `observation_dedup_lease` is the per-project sweep lease: one row, `ExpiresAtUnix` in unix
// seconds (an integer, so the CAS that takes the lease is a numeric comparison rather than a
// text-format guess). It is claimed by a conditional UPDATE and expires on its own, so a sweep
// that dies mid-pass cannot block the next one forever.
[Migration(29, "observation_dedup_pending — durable queue + lease for the off-write dedupe sweep")]
public sealed class M029_ObservationDedupPending : Migration
{
	public override void Up()
	{
		Create.Table("observation_dedup_pending")
			.WithColumn("NodeId").AsString().NotNullable().PrimaryKey()
			.WithColumn("Board").AsString().NotNullable()
			.WithColumn("NodeKey").AsString().NotNullable().WithDefaultValue("")
			.WithColumn("EnqueuedVersion").AsInt64().NotNullable()
			.WithColumn("EnqueuedStatus").AsString().NotNullable().WithDefaultValue("")
			.WithColumn("ExcludeNodeId").AsString().Nullable()
			.WithColumn("SessionId").AsString().Nullable()
			.WithColumn("Attempts").AsInt32().NotNullable().WithDefaultValue(0)
			.WithColumn("EnqueuedAt").AsString().NotNullable()
			.WithColumn("NextAttemptAt").AsString().NotNullable()
			.WithColumn("LastError").AsString().Nullable();

		Create.Table("observation_dedup_lease")
			.WithColumn("Id").AsString().NotNullable().PrimaryKey()
			.WithColumn("Owner").AsString().Nullable()
			.WithColumn("ExpiresAtUnix").AsInt64().NotNullable().WithDefaultValue(0);
	}

	public override void Down()
	{
		Delete.Table("observation_dedup_lease");
		Delete.Table("observation_dedup_pending");
	}
}
