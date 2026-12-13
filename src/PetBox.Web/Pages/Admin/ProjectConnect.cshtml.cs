using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;
using PetBox.Core.Auth;
using PetBox.Core.Features;
using PetBox.Core.Models;
using PetBox.Web.Auth;

namespace PetBox.Web.Pages.Admin;

// Onboarding helper: issue a project-scoped API key and show copy-paste config to
// wire a coding agent's MCP client to this PetBox instance. The key is shown
// exactly once (only the value lives in the response; only the row is persisted).
// Boards/stores/sessions are then created by the agent via the MCP tools.
// The consumer isn't necessarily an agent — a plain REST client works the same way — hence the
// page's neutral "issue an access key" framing (admin-routes-and-pages item 9); the wiring
// instructions below are agent-flavored because that's the common case, not because the key itself
// is agent-only.
[Authorize(Policy = "WorkspaceAdmin")]
// {projectKey} in the route IS the target tenant; ProjectWorkspaceBindingFilter still binds it to
// {workspaceKey} as a ROUTING question (404 on a mismatched URL), which is a different question.
[TenantFrom(TenantSource.Route, "projectKey")]
public sealed class ProjectConnectModel : PageModel
{
	readonly IProjectDirectory _projects;
	readonly AgentKeyAdminService _keys;
	readonly FeatureFlags _features;

	public ProjectConnectModel(IProjectDirectory projects, AgentKeyAdminService keys, FeatureFlags features)
	{
		_projects = projects;
		_keys = keys;
		_features = features;
	}

	// Scopes pre-checked for an agent that uses Tasks/Memory/Sessions. Sessions
	// ride on the tasks:* scopes (no dedicated sessions scope) — see SessionTools.
	//
	// `agents:read` USED to be here, because the kit fetched its role/tier/spawn/escalation document
	// from the server and 403'd into a silent fallback without it. It is gone with the scope itself
	// (work agent-defs-server-teardown): the definition is now built from files on disk, so a key
	// needs nothing to wire an agent up.
	public static readonly IReadOnlyList<string> AgentDefaultScopes =
	[
		ApiKeyScopes.TasksRead, ApiKeyScopes.TasksWrite,
		ApiKeyScopes.MemoryRead, ApiKeyScopes.MemoryWrite,
	];

	// authz-bypass-project-create: route-only bind — see Admin/Projects.cshtml.cs for why.
	[FromRoute(Name = "workspaceKey")]
	public string WorkspaceKey { get; set; } = string.Empty;

	[FromRoute(Name = "projectKey")]
	public string ProjectKey { get; set; } = string.Empty;

	public Project? Project { get; private set; }
	public bool ProjectNotFound { get; private set; }
	public string? ErrorMessage { get; private set; }

	// Set only on the POST response right after minting — shown once.
	public string? NewKey { get; private set; }

	// The supported wire harnesses — exactly this set, each delivered to only when the run names
	// it via `--harness <id>` (which is REQUIRED on wire/apply: a bare wire exits 2 before
	// anything is written, and `--profile` alone does not satisfy it).
	public static readonly IReadOnlyList<string> SupportedHarnessIds =
	[
		"claude-code", "opencode", "pi",
	];

	// The one-command wiring line, per harness: runs the npm kit from the project folder (`.`),
	// passing the per-project env-var name and the explicit `--harness <id>`. Naming `pi` also
	// carries `--force`: pi delivery is gated on it (it confirms the author's tintinweb /
	// agent-rules / petbox-pi config, which wire does not install — without `--force` the run
	// is refused, exit 2). Deliberately NOT `--key <KEY>`: npm writes the full argv of every
	// invocation to `~/.npm/_logs/*.log` in plain text with no rotation, so a key passed as an
	// argument sits there readable indefinitely (key-in-argv-npm-log-leak, E2E onboarding finding
	// 2026-07-28). Instead the key is exported as the env var `petbox-wire` already reads on its
	// own (`process.env[envVar]` in wire.ts, no `--key` needed) — an env assignment is never part
	// of argv, so it never reaches the npm debug log. Two forms because `VAR=value cmd` is POSIX
	// shell syntax that PowerShell/cmd do not understand; the project key is single-quoted in both
	// so a `$`-prefixed key (e.g. "$system") isn't eaten by the shell. Single source of truth for
	// both rendered <pre> blocks and their copy buttons. Null until a key is minted.
	static string WireHarnessSuffix(string harness) =>
		$" --harness {harness}{(harness == "pi" ? " --force" : "")}";

	public string? WireCommandPosix(string harness) => NewKey is null
		? null
		: $"{EnvVarName}={NewKey} npx -y petbox-wire@latest . '{ProjectKey}' --env {EnvVarName}{WireHarnessSuffix(harness)}";

	public string? WireCommandPowerShell(string harness) => NewKey is null
		? null
		: $"$env:{EnvVarName}='{NewKey}'; npx -y petbox-wire@latest . '{ProjectKey}' --env {EnvVarName}{WireHarnessSuffix(harness)}";

	// The scopes THIS caller may issue, not the whole catalog. This page is the OTHER mint surface a
	// WorkspaceAdmin reaches (work workspaceadmin-self-issue-admin-provision-root names
	// Admin/ProjectKeys; onboarding mints here, through the same unguarded MintAsync), so filtering
	// only the one form would have left the identical hole one click away. Cosmetics over the server
	// gate in AgentKeyAdminService, which is what a forged POST actually meets.
	public IReadOnlyList<ApiKeyScope> AllScopes =>
		ApiKeyScopes.GrantableBy(KeyIssuer.From(User).MayGrantPrivileged);

	// Absolute MCP endpoint for this instance, derived from the current request so
	// it works behind a reverse proxy without extra config.
	public string McpUrl => $"{Request.Scheme}://{Request.Host}{Request.PathBase}/mcp";

	// Per-project env var name for the key, so several projects coexist on one machine
	// (a single PETBOX_API_KEY can't): PETBOX_<PROJECT>_API_KEY, project sanitised to
	// A-Z0-9_ (e.g. "$system" -> PETBOX_SYSTEM_API_KEY).
	public string EnvVarName => $"PETBOX_{EnvSlug(ProjectKey)}_API_KEY";
	static string EnvSlug(string key) =>
		System.Text.RegularExpressions.Regex.Replace(key, "[^A-Za-z0-9]+", "_").Trim('_').ToUpperInvariant();

	// Public, key-free docs. The prompt links here instead of duplicating content.
	string DocBase => $"{Request.Scheme}://{Request.Host}{Request.PathBase}";
	public string DocAgentUrl => $"{DocBase}/doc/agent";
	public string DocOverviewUrl => $"{DocBase}/doc/overview";
	public string DocMethodologyUrl => $"{DocBase}/doc/methodology";
	public string DocOnboardingUrl => $"{DocBase}/doc/onboarding";

	public async Task<IActionResult> OnGetAsync()
	{
		Project = await _projects.GetAsync(ProjectKey);
		if (Project is null) { ProjectNotFound = true; return Page(); }
		// A just-minted key rides here across the Post/Redirect/Get from OnPostMint and is shown
		// once; a refresh (no TempData) falls back to the mint form. See Notice.CarryNewKey.
		NewKey = this.TakeNewKey();
		return Page();
	}

	public async Task<IActionResult> OnPostMintAsync(string name, string[]? scopes, int? expiresInHours = null)
	{
		Project = await _projects.GetAsync(ProjectKey);
		if (Project is null) { ProjectNotFound = true; return Page(); }

		if (string.IsNullOrWhiteSpace(name))
		{
			ErrorMessage = "Name is required.";
			return Page();
		}

		var raw = scopes is null ? "" : string.Join(",", scopes);
		var (valid, invalid) = ApiKeyScopes.Validate(raw);
		if (invalid.Count > 0)
		{
			ErrorMessage = "Unknown scope(s): " + string.Join(", ", invalid);
			return Page();
		}
		if (valid.Count == 0)
		{
			ErrorMessage = "Select at least one scope.";
			return Page();
		}

		if (expiresInHours is < 0)
		{
			ErrorMessage = "Expiry must be zero or more hours (leave empty for a non-expiring key).";
			return Page();
		}

		// A temporary key straight from the UI (work ui-key-expiry). Empty/0 keeps the historical
		// behaviour — a key with no expiry — so this form does not change what an admin gets by
		// ignoring the field.
		var expiresAt = expiresInHours is { } hours and > 0 ? DateTime.UtcNow.AddHours(hours) : (DateTime?)null;

		// Same two calls ProjectDetail's OnPostCreateKeyAsync makes — MintAsync owns the raw secret's
		// generation and the project-existence check.
		var minted = await _keys.MintAsync(new AgentKeyMint(name.Trim(), valid, ProjectKey, expiresAt), KeyIssuer.From(User));
		switch (minted)
		{
			case KeyMintResult.Minted m:
				// PRG: carry the one-time key across a redirect to the clean connect URL, so a refresh
				// re-POSTs nothing (no accidental second key) yet the key still shows exactly once.
				this.CarryNewKey(m.Key.Key);
				return RedirectToPage(new { workspaceKey = WorkspaceKey, projectKey = ProjectKey });
			case KeyMintResult.NotFound nf:
				ErrorMessage = nf.Reason;
				return Page();
			default:
				ErrorMessage = ((KeyMintResult.Refused)minted).Reason;
				return Page();
		}
	}
}
