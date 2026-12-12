using System.Runtime.InteropServices;
// Aliased because `Architecture` in this namespace would otherwise resolve to the PetBox.Tests.Architecture
// namespace (a namespace member wins over a using-directive import).
using OsArchitecture = System.Runtime.InteropServices.Architecture;

namespace PetBox.Tests.Kql;

// Guards the PLATFORM POLICY of LoadSqleanRegexpInterceptor without pretending to run on that platform:
// the (OS, architecture) -> (RID, extension) table is a pure lookup, so the linux-arm64 and osx-arm64
// branches are exercised from a win-x64 dev box (and vice versa). What this CANNOT prove is that the
// native blob loads — that stays SqleanRegexpProbeTests, which EXECUTES regexp_like over SQLite and
// therefore only passes where the vendored binary for the running platform actually loaded.
//
// The output-layout test is the other half of the "vendored but not copied" failure mode: a RID can be
// present in src/PetBox.Log.Core/native/ and still never reach the output folder the resolver reads.
public sealed class SqleanRegexpAssetTests
{
	[Theory]
	[InlineData("windows", OsArchitecture.X64, "win-x64", "dll")]
	[InlineData("linux", OsArchitecture.X64, "linux-x64", "so")]
	[InlineData("linux", OsArchitecture.Arm64, "linux-arm64", "so")]
	[InlineData("osx", OsArchitecture.Arm64, "osx-arm64", "dylib")]
	public void ResolveAsset_SupportedPair_MapsToVendoredRid(
		string os, OsArchitecture architecture, string expectedRid, string expectedExtension)
	{
		var (rid, extension) = LoadSqleanRegexpInterceptor.ResolveAsset(Platform(os), architecture);

		rid.Should().Be(expectedRid);
		extension.Should().Be(expectedExtension);
	}

	[Theory]
	// An arch that is real but has no vendored blob: an x64 Mac, an arm64 Windows box.
	[InlineData("osx", OsArchitecture.X64)]
	[InlineData("windows", OsArchitecture.Arm64)]
	// A different OS entirely.
	[InlineData("freebsd", OsArchitecture.X64)]
	public void ResolveAsset_UnsupportedPair_ThrowsNamingThePairAndTheWayOut(string os, OsArchitecture architecture)
	{
		var act = () => LoadSqleanRegexpInterceptor.ResolveAsset(Platform(os), architecture);

		var exception = act.Should().Throw<PlatformNotSupportedException>().Which;
		// The pair has to be IN the message: a platform refusal nobody can act on is the bug this
		// replaced (a bare "has no binary" on macOS named neither the OS nor the architecture).
		exception.Message.Should().Contain(Platform(os).ToString());
		exception.Message.Should().Contain(architecture.ToString());
		exception.Message.Should().Contain("Features__Logging");
	}

	[Fact]
	public void EverySupportedRid_HasANonEmptyBinaryInTheTestOutput()
	{
		LoadSqleanRegexpInterceptor.VendoredAssets.Should().HaveCount(4);

		foreach (var (_, _, rid, extension) in LoadSqleanRegexpInterceptor.VendoredAssets)
		{
			var path = Path.Combine(AppContext.BaseDirectory, "sqlean", rid, $"regexp.{extension}");
			var binary = new FileInfo(path);
			binary.Exists.Should().BeTrue($"the csproj None/CopyToOutputDirectory item for {rid} must reach the output ({path})");
			binary.Length.Should().BeGreaterThan(0, $"{path} must be a real native binary, not an empty placeholder");
		}
	}

	// Maps a short name to the OSPlatform the resolver is handed; anything not in the table stands for an
	// OS with no vendored asset (the resolver's own unknown-OS path is OSPlatform.Create(OSDescription)).
	static OSPlatform Platform(string os) => os switch
	{
		"windows" => OSPlatform.Windows,
		"linux" => OSPlatform.Linux,
		"osx" => OSPlatform.OSX,
		_ => OSPlatform.Create("FreeBSD 14.0"),
	};
}
