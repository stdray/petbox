using PetBox.Core.Data;
using PetBox.Core.Search;
using PetBox.Memory.Contract;
using PetBox.Sessions.Contract;
using PetBox.Sessions.Data;

namespace PetBox.Web.Search;

// "Why is there no digest for this session?" — ONE derived verdict, computed ONLY from state the
// digest job already writes (card wire-diagnostics §14: no new table, no migration):
//   - the `session-digests` memory entry (does it exist, how far does it reach);
//   - the sessions file's search_cursor / search_deadletter rows (the exact ones SessionDigestJob
//     parks its progress and refusal count in);
//   - the session snapshot itself (Version = message count, Updated = when the last push landed);
//   - the job's own substance floor (MinDistillChars) for the "too little text" case.
// Read-only: no write path, no LLM call, no side effect (a missing digest store is NOT created).
//
// States (closed set — the wire surface carries them verbatim):
//   ready              digest entry exists and covers every message;
//   pending            not distilled yet (queued for the next tick), or a digest lags a newer tail;
//   waiting-for-quiet  session is still hot — the job only distills after quietPeriod of silence;
//   retrying           the last attempt(s) failed AND text after the cursor is still waiting — the
//                      job WILL ask the model again on a later tick (the empty-answer branch holds
//                      the cursor; a refusal followed by new messages lands here too);
//   refused            the model refused the last delta: the job ADVANCED the cursor past those
//                      messages, so they are never re-distilled — nothing is queued and only a NEW
//                      message triggers another attempt (NOT the same future as `retrying`);
//   dead-lettered      MaxAttempts refusals/empty answers spent — the job skips the session
//                      (a reindex clears it);
//   too-short          transcript is below MinDistillChars — no digest is ever written for it;
//   no-digest          cursor is already at the last message but no entry exists (processed and
//                      dropped as junk, or the entry was deleted).
public sealed record SessionDigestStatus(
	string State, string Detail, long Cursor, long Version, int Attempts, int MaxAttempts, bool DeadLettered)
{
	public const string Ready = "ready";
	public const string Pending = "pending";
	public const string WaitingForQuiet = "waiting-for-quiet";
	public const string Retrying = "retrying";
	public const string Refused = "refused";
	public const string DeadLetteredState = "dead-lettered";
	public const string TooShort = "too-short";
	public const string NoDigest = "no-digest";
}

public sealed class SessionDigestStatusService
{
	readonly IScopedDbFactory<SessionsDb> _factory;
	readonly IMemoryService _memory;
	readonly TimeSpan _quietPeriod;

	public SessionDigestStatusService(IScopedDbFactory<SessionsDb> factory, IMemoryService memory,
		TimeSpan? quietPeriod = null)
	{
		_factory = factory;
		_memory = memory;
		_quietPeriod = quietPeriod ?? SessionDigestJob.DefaultQuietPeriod;
	}

	public async Task<SessionDigestStatus> DescribeAsync(string projectKey, SessionSnapshot snapshot,
		CancellationToken ct = default)
	{
		var sessionId = snapshot.SessionId;
		var index = SessionDigestJob.CursorName(sessionId);
		var cursors = new SqliteIndexCursorStore(() => _factory.NewEnsuredConnection(projectKey));
		var cursor = await cursors.GetCursorAsync(index, ct);
		var (attempts, dead) = await cursors.GetAttemptsAsync(index, SessionDigestJob.DeadLetterType, sessionId, ct);
		// StoreExistsAsync first: MemoryService.GetAsync THROWS on a missing store, and a read
		// surface must neither create the store nor fail because distillation never ran.
		var entry = await _memory.StoreExistsAsync(projectKey, SessionDigestJob.Store, ct)
			? await _memory.GetAsync(projectKey, SessionDigestJob.Store, sessionId, ct)
			: null;

		var version = snapshot.Version;
		const int max = SessionDigestJob.MaxAttempts;

		if (dead)
			return new(SessionDigestStatus.DeadLetteredState,
				$"dead-lettered after {attempts} refused or empty model answer(s) (budget {max}): the digest job asks no more — search_reindex clears the dead-letter and retries",
				cursor, version, attempts, max, true);

		if (attempts > 0)
		{
			// Two DIFFERENT futures hide behind one attempt counter, and the cursor tells them
			// apart: the empty-answer branch HOLDS the cursor (the same text will be re-asked), while
			// a model refusal ADVANCES it past the rejected delta (those messages are never retried;
			// only a NEW message triggers another attempt). Calling both "retrying" promises a digest
			// that will not arrive in the refusal case.
			if (cursor < version)
				return new(SessionDigestStatus.Retrying,
					$"the model refused or returned an empty answer on the last {attempts} attempt(s) (budget {max}); " +
					$"{version - cursor} message(s) after the cursor ({cursor}/{version}) will be sent again on a later tick" +
					(entry is null ? "; no digest written yet" : $"; an older digest remains covering messages 1..{cursor}"),
					cursor, version, attempts, max, false);
			return new(SessionDigestStatus.Refused,
				$"the model refused the last delta on {attempts} attempt(s) (budget {max}); the cursor moved past those messages " +
				$"({cursor}/{version}), so they are NOT retried — a new message is needed to ask again" +
				(entry is null ? "; no digest written" : $"; an older digest remains covering messages 1..{cursor}"),
				cursor, version, attempts, max, false);
		}

		var hot = snapshot.Updated > DateTime.UtcNow - _quietPeriod;

		if (entry is not null)
			return cursor >= version
				? new(SessionDigestStatus.Ready, $"digest written, covers all {version} message(s)",
					cursor, version, 0, max, false)
				: new(SessionDigestStatus.Pending,
					$"digest covers messages 1..{cursor}; {version - cursor} newer message(s) await the next digest pass" +
					(hot ? " (session still hot — waits for silence)" : ""),
					cursor, version, 0, max, false);

		if (cursor >= version)
		{
			if (!SessionDigestJob.IsSubstantial(snapshot.Messages))
				return new(SessionDigestStatus.TooShort,
					$"session text is below the distillation floor ({SessionDigestJob.MinDistillChars} chars) — no digest is written for it; the cursor already moved past all {version} message(s)",
					cursor, version, 0, max, false);
			return new(SessionDigestStatus.NoDigest,
				$"no digest entry and the cursor is already at message {cursor} of {version} — the text was processed and nothing was kept (a junk digest was cleaned up, or the entry was deleted)",
				cursor, version, 0, max, false);
		}

		if (hot)
			return new(SessionDigestStatus.WaitingForQuiet,
				$"session is still hot — the digest job distills only after {_quietPeriod.TotalMinutes:0.#} min of silence (cursor {cursor}/{version})",
				cursor, version, 0, max, false);

		return new(SessionDigestStatus.Pending,
			$"queued — not distilled yet (cursor {cursor}/{version}); the next enrichment tick picks it up when a chat route is available",
			cursor, version, 0, max, false);
	}
}
