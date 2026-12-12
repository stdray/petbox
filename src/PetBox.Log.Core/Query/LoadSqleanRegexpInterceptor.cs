using System.Data.Common;
using System.Runtime.InteropServices;
using LinqToDB.Interceptors;
using Microsoft.Data.Sqlite;

namespace PetBox.Log.Core.Query;

// Loads the vendored sqlean `regexp` SQLite extension (nalgeon/sqlean 0.28.3) on every SQLite
// connection linq2db opens for a LogDb. SQLite loadable extensions are per-connection, so we (re)load
// on ConnectionOpened.
//
// This makes sqlean's `regexp_*` SQL functions available so the KQL translator can map `matches regex`,
// `extract`, the lowered `has`/`has_cs`, and the well-formedness gates of the typed conversions
// (tolong/todouble) straight to native SQL (regexp_like / regexp_capture — see KqlSqlExpressions). This
// is the ONLY interceptor attached to LogDb — no .NET scalar UDFs remain in the KQL path.
//
// The binary is vendored per-RID and copied to the output under `sqlean/<rid>/regexp.<ext>` (see
// PetBox.Log.Core.csproj). We resolve the absolute path off AppContext.BaseDirectory by current OS AND
// architecture and call SqliteConnection.LoadExtension — Microsoft.Data.Sqlite auto-enables extension
// loading, and the entry point is inferred as `sqlite3_regexp_init` from the `regexp.*` filename.
sealed class LoadSqleanRegexpInterceptor : ConnectionInterceptor
{
	public static readonly LoadSqleanRegexpInterceptor Instance = new();

	// The supported (OS, architecture) -> (RID folder, native file extension) table. A native blob is
	// architecture-specific, so the OS alone never picks one: an arm64 process loading an x64 ELF/Mach-O
	// dies inside dlopen on the FIRST connection. Every RID listed here has a vendored binary under
	// src/PetBox.Log.Core/native/sqlean-regexp/<rid>/ copied to the output by the csproj.
	//
	// Deliberately absent: musl (sqlean publishes glibc assets only) and any osx-x64 binary (Mac hardware in
	// play is arm64; add the RID here plus its csproj None item if that changes).
	internal static readonly (OSPlatform Os, Architecture Architecture, string Rid, string Extension)[] VendoredAssets =
	[
		(OSPlatform.Windows, Architecture.X64, "win-x64", "dll"),
		(OSPlatform.Linux, Architecture.X64, "linux-x64", "so"),
		(OSPlatform.Linux, Architecture.Arm64, "linux-arm64", "so"),
		(OSPlatform.OSX, Architecture.Arm64, "osx-arm64", "dylib"),
	];

	public override void ConnectionOpened(ConnectionEventData eventData, DbConnection connection)
	{
		Load(connection);
		base.ConnectionOpened(eventData, connection);
	}

	public override async Task ConnectionOpenedAsync(
		ConnectionEventData eventData, DbConnection connection, CancellationToken cancellationToken)
	{
		Load(connection);
		await base.ConnectionOpenedAsync(eventData, connection, cancellationToken).ConfigureAwait(false);
	}

	static void Load(DbConnection connection)
	{
		if (connection is not SqliteConnection c)
			return;
		// LoadExtension is idempotent enough per connection (re-loading the same extension is a no-op in
		// SQLite); a fresh connection each open means we simply load once per connection.
		c.LoadExtension(ResolveRegexpPath());
	}

	// The whole platform policy, as a pure lookup so a test can exercise every pair without pretending to
	// run on that platform: (OS, architecture) -> (RID folder, native file extension). An unsupported pair
	// throws with a message that NAMES the pair and the way out, so it surfaces as a clear platform refusal
	// instead of as a cryptic native load failure (or, worse, a green /health over a dead LogDb).
	internal static (string Rid, string Extension) ResolveAsset(OSPlatform os, Architecture architecture)
	{
		foreach (var (assetOs, assetArchitecture, rid, extension) in VendoredAssets)
		{
			if (assetOs == os && assetArchitecture == architecture)
				return (rid, extension);
		}

		var supported = string.Join(", ", VendoredAssets.Select(a => a.Rid));
		throw new PlatformNotSupportedException(
			$"sqlean regexp is vendored only for {supported}; this process is '{os}' ({architecture}) and has no "
			+ "binary, so the Log module cannot open a LogDb here. The Log module is unavailable on this "
			+ "platform: disable it with Features__Logging=false (and Seq__SelfLog__Enabled=false) until a "
			+ $"binary is vendored for '{os}' ({architecture}).");
	}

	// Maps the current OS/arch through ResolveAsset and returns the absolute path to regexp.<ext> next to
	// the app. Missing file in the output stays a loud FileNotFoundException — that is a build/layout bug,
	// not an unsupported platform.
	static string ResolveRegexpPath()
	{
		var os = OperatingSystem.IsWindows() ? OSPlatform.Windows
			: OperatingSystem.IsLinux() ? OSPlatform.Linux
			: OperatingSystem.IsMacOS() ? OSPlatform.OSX
			: OSPlatform.Create(RuntimeInformation.OSDescription);
		var (rid, ext) = ResolveAsset(os, RuntimeInformation.ProcessArchitecture);

		var path = Path.Combine(AppContext.BaseDirectory, "sqlean", rid, $"regexp.{ext}");
		if (!File.Exists(path))
		{
			throw new FileNotFoundException(
				$"Vendored sqlean regexp extension not found for RID '{rid}'. Expected it at '{path}' "
				+ "(copied from src/PetBox.Log.Core/native/sqlean-regexp/<rid>/ by the csproj None/CopyToOutputDirectory "
				+ "item). Ensure PetBox.Log.Core built and the output layout is intact.",
				path);
		}
		return path;
	}
}
