using System.Text;
using PetBox.LlmRouter.Contract;

namespace PetBox.Web.Tasks;

// The observation dedupe judge — a SECOND opinion on a passing cosine score, not a formality
// (work observation-dedup-judges-the-score). It is shown the top-N candidates and may name ANY of
// them or none.
//
// Extracted verbatim out of ObservationDedupService when the semantic leg moved off the write path
// (work chore-dedupe-off-write): the judge itself was never the problem — the 5 s budget it shared
// with a user-facing write was. It is now called ONLY by ObservationDedupSweepJob, which is why it
// takes a budget as an argument instead of owning a constant: the write path's "how long a human
// will wait" ceiling (5 s, hit by 3 of 4 judged decisions on production) has no business here.
//
// Modelled on SessionFactsJob's own write-gate judge (system prompt + strict reply + at most ONE
// corrective retry — not a chat-burn loop).
internal sealed class ObservationDedupJudge(ILlmClient? llm)
{
	const int JudgeMaxTokens = 200;

	// The ONLY tokens allowed to reach the board: an allowlist, because the alternative — a
	// fragment of the model's reply — is untrusted text in a user-visible comment.
	internal const string UnavailableNoRoute = "no-route";
	internal const string UnavailableTimeout = "timeout";
	internal const string UnavailableUnparseable = "unparseable";
	internal const string UnavailableError = "error";
	// Not a judge failure at all, but the same "no verdict this pass" class: the candidate the probe
	// (or the judge) named had vanished by the time the merge looked it up, so there was nothing to
	// merge onto. Its own token because none of the four above describes it, and a token is the only
	// thing allowed to reach the board — never the key, and never a fragment of the model's reply.
	internal const string UnavailableCanonicalGone = "canonical-gone";

	// The visible mark a node gets when the judge never answered — the SAME prefix the write path
	// used before the move, so existing boards, log queries and reader expectations still hold.
	// It rides TaskNodeInput/NodePatch.Reason -> an `artifact:reason` system comment.
	internal const string UnjudgedReasonPrefix = "dedupe not checked: judge unavailable";

	const string JudgePrompt =
		"""
		You are the duplicate gate of an incident board. The CANDIDATE is a NEW finding about to be
		recorded. EXISTING lists findings already on the board, each preceded by its KEY. Answer with
		ONE line and nothing else:
		  SAME <key>   the candidate is THE SAME problem as that finding — a repeat sighting of one
		               defect, merely reworded or carrying new evidence, so one fix would close both.
		  NONE         the candidate is a DIFFERENT problem from every finding listed.
		Sharing a component, subsystem, tool, file or vocabulary is NOT the same problem. Same
		subsystem with a different failure, different trigger or contradictory conclusion is NONE.
		When in doubt answer NONE.
		""";

	const string JudgeCorrection = "Answer with exactly one line: `SAME <key>` or `NONE`. Nothing else.";

	// Everything the judge needs, and every "no answer" path returns Available=false so the caller
	// gives up on this attempt rather than merging.
	internal async Task<JudgeAnswer> AskAsync(string project, string candidateText,
		IReadOnlyList<(string Key, double Score)> ranked, IReadOnlyList<(string Key, string Text)> pool,
		TimeSpan budget, CancellationToken ct)
	{
		// No client configured is a MISSING ROUTE, not a transient failure: same "leave it for the
		// next sweep (or the visible mark)" outcome, and there is nothing to spend a budget on.
		if (llm is null) return JudgeAnswer.Unavailable("no-client", UnavailableNoRoute);

		var texts = new Dictionary<string, string>(StringComparer.Ordinal);
		foreach (var (key, body) in pool) texts[key] = body;
		var user = new StringBuilder().AppendLine("CANDIDATE:").AppendLine(candidateText);
		foreach (var (key, _) in ranked)
		{
			user.AppendLine().Append("EXISTING ").Append(key).AppendLine(":");
			user.AppendLine(texts.TryGetValue(key, out var body) ? body : "");
		}
		var prompt = user.ToString();

		// The budget starts BEFORE the route check: IsAvailableAsync is a call onto the router too,
		// so a route that answers slowly is exactly a route the caller must not wait on.
		using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
		timeout.CancelAfter(budget);
		try
		{
			if (!await llm.IsAvailableAsync(project, LlmCapability.Chat, timeout.Token))
				return JudgeAnswer.Unavailable("unavailable", UnavailableNoRoute);

			var first = await ChatAsync(project, prompt, timeout.Token);
			if (TryParseVerdict(first, ranked, out var key))
				return JudgeAnswer.Same(key);

			// ONE corrective retry, and ONLY for "a reply arrived but did not parse". A timeout, a
			// transport error, a circuit breaker or a missing route never reaches this line — the
			// catches below turn those into an unavailable verdict on the FIRST attempt, spending no
			// second call out of a budget that is already suspect.
			var retry = await ChatAsync(project, prompt, timeout.Token,
				[new ChatMessage("assistant", first), new ChatMessage("user", JudgeCorrection)]);
			if (TryParseVerdict(retry, ranked, out var retryKey)) return JudgeAnswer.Same(retryKey);
			// Two replies, neither parseable. The log carries a clipped excerpt for diagnosis; the
			// TOKEN carried onto the board is the allowlisted `unparseable`, never the reply.
			return JudgeAnswer.Unavailable("unparseable:" + Clip(retry, 60), UnavailableUnparseable);
		}
		catch (OperationCanceledException) when (!ct.IsCancellationRequested)
		{
			return JudgeAnswer.Unavailable("timeout", UnavailableTimeout);
		}
		catch (OperationCanceledException) { throw; }
		catch (Exception ex) { return JudgeAnswer.Unavailable("error:" + ex.GetType().Name, UnavailableError); }
	}

	async Task<string> ChatAsync(string project, string user, CancellationToken ct,
		IReadOnlyList<ChatMessage>? extra = null)
	{
		List<ChatMessage> messages = [new("system", JudgePrompt), new("user", user)];
		if (extra is { Count: > 0 }) messages.AddRange(extra);
		var res = await llm!.ChatAsync(project, new ChatRequest(messages, Temperature: 0.0, MaxTokens: JudgeMaxTokens), ct);
		return res.Text;
	}

	// STRICT: exactly `NONE`, or `SAME <a key that was offered>`. Prose, a JSON object, a key that
	// was never shown, an empty answer — all fail to parse, and a failed parse is "unavailable"
	// (never a silent merge and never a silent "different"). A fence or surrounding quotes/bold
	// markers are unwrapped first: that is formatting, not a different answer.
	static bool TryParseVerdict(string? raw, IReadOnlyList<(string Key, double Score)> offered, out string? key)
	{
		key = null;
		if (string.IsNullOrWhiteSpace(raw)) return false;
		var s = raw.Trim().Trim('`', '*', '"', '\'', ' ', '\r', '\n', '\t');
		if (s.Equals("NONE", StringComparison.OrdinalIgnoreCase)) return true;
		var parts = s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
		if (parts.Length != 2 || !parts[0].TrimEnd(':', '.').Equals("SAME", StringComparison.OrdinalIgnoreCase)) return false;
		var named = parts[1].Trim('`', '"', '\'', ',', '.', ':');
		foreach (var (offer, _) in offered)
			if (string.Equals(offer, named, StringComparison.OrdinalIgnoreCase)) { key = offer; return true; }
		return false;
	}

	static string Clip(string s, int max) => s.Length > max ? s[..max] + "…" : s;
}

// The judge's answer, or why there is none. `Key` is always one of the keys the judge was SHOWN (a
// named-but-unoffered key never parses), and null means it answered NONE — or, when `Available` is
// false, that it never answered at all. `Verdict` is the log label; `UnjudgedToken` is the
// ALLOWLISTED token (see ObservationDedupJudge.Unavailable*) that may travel onto the node as a
// visible mark — never a fragment of the model's reply.
internal sealed record JudgeAnswer(bool Available, string? Key, string Verdict, string? UnjudgedToken = null)
{
	internal static JudgeAnswer Same(string? key) => new(true, key, key is null ? "none" : "same:" + key);
	internal static JudgeAnswer Unavailable(string verdict, string unjudgedToken) => new(false, null, verdict, unjudgedToken);
}
