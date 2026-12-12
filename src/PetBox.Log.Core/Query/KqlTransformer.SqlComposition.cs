using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.CompilerServices;
using Kusto.Language.Syntax;
using LinqToDB;
using Expr = System.Linq.Expressions.Expression;
using ParamExpr = System.Linq.Expressions.ParameterExpression;
using LambdaExpr = System.Linq.Expressions.LambdaExpression;
using MemberBinding = System.Linq.Expressions.MemberBinding;

namespace PetBox.Log.Core.Query;

// ========================================================================================
// SINGLE-SQL-PATH (spec: kql-single-path-impl). HISTORY, stated once: the post-split ops used to run in an
// in-memory row-by-row path, and 4e35c8e2 DELETED it. Today they fold into ONE composable SQL query —
// count, distinct, project, extend, order/sort, take, top, where, summarize, join, lookup, mv-expand, parse
// — and an op that cannot compose is REFUSED, never handed to a second path (see the compose loop).
//
// THE LOGICAL-TYPE ↔ STORAGE-TYPE MAPPING LAYER
//   A pipeline column carries a LOGICAL type (KqlColumn.ClrType — DateTime/TimeSpan/string/long/int/
//   double/bool, what the user/log_query/tests see) distinct from its STORAGE type (the CLR type the SQL
//   expression produces). The record/SQL scalar contexts represent a KQL datetime as epoch-ms `long` and a
//   timespan as ticks `long` (so the tree stays SQL-translatable); everything else has STORAGE == LOGICAL.
//   The ONLY diverging pairs: DateTime↔long(epoch-ms), DateTime?↔long?, TimeSpan↔long(ticks).
//   Storage→logical conversion happens EXACTLY ONCE, at materialization (StorageToLogical), so instant/
//   duration columns come back as DateTime/TimeSpan and pinned ClrTypes are preserved.
//
// COMPOSABLE STATE (SqlStage)
//   Instead of materializing after each op, a migrated op returns a SqlStage: the composable IQueryable
//   (element type = the record type, or a runtime-emitted DynRow after a project/extend/distinct), its
//   LOGICAL column schema, a ScalarContext factory over the element type (EmittedStorageScalarContext for
//   emitted rows — so a DOWNSTREAM stage resolves columns an upstream stage produced), and how to
//   materialize one element to a logical object?[]. Ops CHAIN in SQL (project→order→take = one query); an
//   op that cannot compose — an expression the storage context cannot translate, a construct with no SQL
//   arm — returns null, and the compose loop then REFUSES it with a precise error. Nothing runs elsewhere.
//
// LOGICAL TYPING (Option 2)
//   Each project/extend output expression is compiled TWICE: over the record/emitted context (STORAGE,
//   for the SELECT) and over RowScalarContext purely to read its LOGICAL type (.Type). RowScalarContext is
//   the semantic authority (it carries the same logical typing the materialized rows do): if it throws, the
//   query errors identically on both pipeline positions; if it accepts, the storage value is
//   mapping-converted to that logical type.
//
// NON-TRANSLATABLE OUTPUT = REFUSAL: if an output expression cannot be translated in the storage context (it
//   THROWS), the WHOLE stage returns null and the operator is REFUSED with that precise error. As of the
//   datetime-translation wave this fires for ZERO expressions in the test suite (bin(datetime,timespan), the
//   last gap, now translates via epoch-ms bucketing). Its resolution is always to ADD the SQL translation —
//   there is no in-memory path for an expression to survive in.
//
// PROVIDER PARITY (DynRow / ordinal string order)
//   Production is always linq2db (SQLite); the differential suite adds DuckDb over the SAME linq2db path.
//   No caller passes a plain in-memory IQueryable any more, but the two rules below are what keep every
//   provider in agreement if one ever does. Emitted rows derive from DynRow (structural equality) so
//   EnumerableQuery's .Distinct() dedups BY VALUE like SQL DISTINCT.
//   String ORDER BY passes StringComparer.Ordinal to OrderBy: linq2db ignores it (SQL default collation =
//   BINARY = ordinal-byte), EnumerableQuery honors it — so all three (in-memory Ordinal, SQLite BINARY,
//   EnumerableQuery) agree on ordinal. Numeric/temporal(epoch-ms)/bool keys are collation-free.
// ========================================================================================
public static partial class KqlTransformer
{
	// The composable SQL pipeline state (see header). Migrated ops transform one SqlStage into the next.
	sealed class SqlStage
	{
		public required IQueryable Query { get; init; }
		public required Type ElementType { get; init; }
		public required IReadOnlyList<KqlColumn> Columns { get; init; }      // LOGICAL output schema
		public required Func<ParamExpr, ScalarContext> MakeContext { get; init; } // compile exprs over ElementType (storage domain)
		public required Func<object, object?[]> ToLogicalRow { get; init; }  // one element → logical object?[]
	}

	// Compiles a join/lookup right subquery to a composable SqlStage (null when it isn't fully SQL).
	delegate SqlStage? SqlSubqueryRunner(Expression rightExpr, string opName);

	// The shared compose loop: threads a run of migrated ops through SqlStage transforms. Returns the
	// composed stage, how many ops composed, and a count-terminal if hit. Used by the top-level pipeline
	// AND by a join/lookup right subquery (so a right side composes as a SQL subquery too).
	static (SqlStage Stage, int Composed, KqlResult? Counted) ComposeLoop(
		SqlStage initial, IReadOnlyList<SyntaxNode> postOps, DateTime now, SqlSubqueryRunner sqlRunSub, KqlTranslationOptions options)
	{
		var dialect = options.Dialect;
		var stage = initial;
		var composed = 0;
		KqlResult? counted = null;
		for (; composed < postOps.Count; composed++)
		{
			// `count` emits exactly ONE row: TERMINAL when it is the last op (one COUNT round trip, the same
			// { Count: long } result as ever), and COMPOSABLE when anything follows it — `| count | project Count`
			// runs the later stages over that row in the SAME SQL query (ComposeCount).
			if (postOps[composed] is CountOperator)
			{
				if (composed + 1 == postOps.Count)
				{
					counted = SqlCount(stage);
					composed++;
					break;
				}
				stage = ComposeCount(stage, now);
				continue;
			}
			// A no-`by` summarize is ONE row too, and likewise composes: SqlSummarizeNoBy returns a one-row
			// SqlStage (the Kusto empty-input default row is built INTO the query) instead of terminating, so a
			// following project/extend/where/order/take/summarize threads over that row like over any other
			// stage. That is the whole fix: no later operator needs to be special-cased. Null → REFUSED.
			if (postOps[composed] is SummarizeOperator { ByClause: null } noBy)
			{
				if (SqlSummarizeNoBy(stage, noBy, now, options) is not { } oneRow)
					break;
				stage = oneRow;
				continue;
			}
			var next = postOps[composed] switch
			{
				DistinctOperator distinct => ComposeDistinct(stage, distinct, now),
				ProjectOperator project => ComposeProject(stage, project, now),
				ProjectAwayOperator away => ComposeProjectAway(stage, away, now),
				ProjectKeepOperator keep => ComposeColumnSelection(stage, keep.Expressions, "project-keep", now),
				ProjectByNamesOperator byNames => ComposeColumnSelection(
					stage, byNames.Expressions, "project-by-names", now, specifierOrder: true, ignoreUnknownNames: true),
				ProjectRenameOperator rename => ComposeProjectRename(stage, rename, now),
				ProjectReorderOperator reorder => ComposeProjectReorder(stage, reorder, now),
				ExtendOperator extend => ComposeExtend(stage, extend, now),
				SummarizeOperator summarize => ComposeSummarize(stage, summarize, now, options),
				ParseOperator parse => ComposeParse(stage, parse, now),
				JoinOperator join => ComposeJoin(stage, join, now, sqlRunSub, options.DefaultJoinKind),
				LookupOperator lookup => ComposeLookup(stage, lookup, now, sqlRunSub),
				SortOperator sort => ComposeOrder(stage, sort, now),
				TakeOperator take => ComposeTake(stage, take),
				TopOperator top => ComposeTop(stage, top, now),
				MvExpandOperator mvExpand => ComposeMvExpand(stage, mvExpand, dialect, now),
				FilterOperator filter => ComposeWhere(stage, filter, now),
				_ => null,
			};
			if (next is null)
				break;
			stage = next;
		}
		return (stage, composed, counted);
	}

	// The SQL right-subquery runner: validates the same-log rule, then composes the whole right pipeline to a
	// SqlStage — null when it is not fully SQL-composable (an op that would not compose, or a terminal count).
	// The caller (ComposeJoin/ComposeLookup) then returns null too, and the join/lookup is REFUSED: there is
	// no in-memory hash join to fall back to.
	static SqlStage? TryComposeSubqueryStage<T>(SyntaxNode rightExpr, IQueryable<T> source, DateTime now,
		string opName, RootSpec<T> spec, KqlTranslationOptions options, SqlSubqueryRunner sqlRunSub)
	{
		var ops = FlattenPipeline(rightExpr).ToList();
		if (ops.Count == 0 || ops[0] is not NameReference tbl)
			throw new UnsupportedKqlException($"{opName} right side must be a subquery over '{spec.TableName}'");
		if (!string.Equals(tbl.SimpleName, spec.TableName, StringComparison.Ordinal))
			throw new UnsupportedKqlException(
				$"{opName} right side must be the same log ('{spec.TableName}'); cross-log/table joins are not supported (got '{tbl.SimpleName}')");

		var pipeline = ops.Skip(1).ToList();
		var splitAt = pipeline.FindIndex(IsShapeChangingOp);
		var (preOps, postOps) = splitAt < 0
			? (pipeline, new List<SyntaxNode>())
			: (pipeline.Take(splitAt).ToList(), pipeline.Skip(splitAt).ToList());

		var preResult = ApplyPipeline(source, preOps, spec.MakeContext);
		var (stage, composed, counted) = ComposeLoop(RecordStage(preResult, spec), postOps, now, sqlRunSub, options);
		if (counted is not null || composed < postOps.Count)
			return null; // right side isn't fully SQL → the join/lookup is refused (no in-memory path)
		return stage;
	}

	// The initial stage: the pre-split linq2db IQueryable of the record type; columns/context/materializer
	// come straight from the root spec (identical to the pre-migration record shape).
	static SqlStage RecordStage<T>(IQueryable<T> query, RootSpec<T> spec) => new()
	{
		Query = query,
		ElementType = typeof(T),
		Columns = spec.Columns,
		MakeContext = spec.MakeContext,
		ToLogicalRow = o => spec.ToRow((T)o),
	};

	// Same stage shape, new (ordered/limited) query — for order/take/top, which do not change the schema.
	static SqlStage WithQuery(SqlStage stage, IQueryable query) => new()
	{
		Query = query,
		ElementType = stage.ElementType,
		Columns = stage.Columns,
		MakeContext = stage.MakeContext,
		ToLogicalRow = stage.ToLogicalRow,
	};

	static KqlResult Materialize(SqlStage stage) =>
		new(stage.Columns, AsAsyncRows(stage.Query, stage.ElementType, stage.ToLogicalRow));

	// ---- count: COUNT(*) over the current stage's query, one SQL round-trip; output identical to the
	// pre-SQL count ({ Count: long }). Reflective over the (possibly emitted) element type. ----
	static KqlResult SqlCount(SqlStage stage) => new([new KqlColumn("Count", typeof(long))], SqlCountRows(stage));

	static async IAsyncEnumerable<object?[]> SqlCountRows(SqlStage stage, [EnumeratorCancellation] CancellationToken ct = default)
	{
		var m = typeof(KqlTransformer).GetMethod(nameof(LongCountGeneric), BindingFlags.NonPublic | BindingFlags.Static)!
			.MakeGenericMethod(stage.ElementType);
		var n = await ((Task<long>)m.Invoke(null, [stage.Query, ct])!).ConfigureAwait(false);
		yield return [n];
	}

	// Fully-qualified linq2db LongCountAsync (binds the IQueryable overload, not the BCL IAsyncEnumerable one).
	static Task<long> LongCountGeneric<TE>(IQueryable<TE> query, CancellationToken ct) => AsyncExtensions.LongCountAsync(query, ct);

	// ---- count, COMPOSING form (ops follow it): the same one-row { Count: long } shape, emitted as a
	// SqlStage so the remaining stages compose over that row in the same SQL query. GROUP BY(x => 1) with the
	// constant key NOT projected collapses to a BARE SQL aggregate (`SELECT COUNT(*) FROM …`), which SQL
	// defines as exactly one row even over an empty table — measured on SQLite and DuckDb, so there is no
	// default row to synthesize here. The stage is then re-rooted as an OPAQUE subquery (ReRootAsSubquery):
	// without that opacity a ROW-CONSUMING follow-up folds into the aggregate and answers wrongly —
	// `events | count | count` returned the table's row count (4) instead of 1, `count | summarize count()` the
	// same. The terminal case keeps the cheaper SqlCount round trip above. ----
	static SqlStage ComposeCount(SqlStage stage, DateTime now)
	{
		var x = Expr.Parameter(stage.ElementType, "x");
		var grouped = DynGroupBy(stage.Query, stage.ElementType, typeof(int), Expr.Lambda(Expr.Constant(1), x));
		var groupingType = typeof(IGrouping<,>).MakeGenericType(typeof(int), stage.ElementType);
		var g = Expr.Parameter(groupingType, "g");
		var countType = EmitRowType([("C0", typeof(long))]);
		var selector = Expr.Lambda(
			Expr.MemberInit(Expr.New(countType),
				Expr.Bind(countType.GetProperty("C0")!, Expr.Convert(Expr.Call(EnumM("Count", 1, stage.ElementType), g), typeof(long)))),
			g);
		var projected = DynTake(DynSelect(grouped, groupingType, countType, selector), countType, 1);
		return MakeEmittedStage(ReRootAsSubquery(projected, countType, 1), countType, [("Count", typeof(long))], now);
	}

	// ---- distinct: SELECT DISTINCT <resolved cols>. Resolves each target over the stage context (record
	// or emitted), so `distinct A` works after a project too. Dedup happens in SQL; the in-memory buffer cap
	// that bounded the old row-by-row dedup went with that path. ----
	static SqlStage ComposeDistinct(SqlStage stage, DistinctOperator distinct, DateTime now)
	{
		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);

		var cols = new List<SqlCol>();
		foreach (var element in distinct.Expressions)
		{
			switch (element.Element)
			{
				case StarExpression:
					if (distinct.Expressions.Count != 1)
						throw new UnsupportedKqlException("distinct *: '*' cannot be combined with other columns");
					foreach (var col in stage.Columns)
						cols.Add(new(col.Name, col.ClrType, ctx.ResolveColumn(col.Name)));
					break;
				case NameReference n:
					{
						var idx = ResolveColumnIndexCI(stage.Columns, n.SimpleName);
						if (idx >= 0)
							cols.Add(new(stage.Columns[idx].Name, stage.Columns[idx].ClrType, ctx.ResolveColumn(n.SimpleName)));
						else
							cols.Add(new(n.SimpleName, typeof(string), ctx.ResolveProperties(n.SimpleName)));
						break;
					}
				case PathExpression p when IsPropertiesPath(p, out var propKey):
					cols.Add(new("Properties." + propKey, typeof(string), ctx.ResolveProperties(propKey)));
					break;
				case ElementExpression el when IsPropertiesIndex(el, out var idxKey):
					cols.Add(new("Properties." + idxKey, typeof(string), ctx.ResolveProperties(idxKey)));
					break;
				default:
					throw new UnsupportedKqlException(
						$"distinct expression '{element.Element.Kind}' not supported (use column refs, Properties.<key>, Properties[\"key\"], or '*')");
			}
		}

		return BuildEmittedStage(stage.Query, stage.ElementType, param, cols, distinct: true, now);
	}

	// ---- project: SELECT <renamed/computed cols>. Dual-compile (storage + logical). Sequential refs
	// resolve through DerivedColumnContext (input columns win; a projected NEW name is referenceable). ----
	static SqlStage? ComposeProject(SqlStage stage, ProjectOperator project, DateTime now)
	{
		var param = Expr.Parameter(stage.ElementType, "e");
		var baseCtx = stage.MakeContext(param);
		var inputNames = new HashSet<string>(stage.Columns.Select(c => c.Name), StringComparer.OrdinalIgnoreCase);
		var defined = new Dictionary<string, Expr>(StringComparer.OrdinalIgnoreCase);
		var storageCtx = new DerivedColumnContext(baseCtx,
			name => inputNames.Contains(name) ? null : defined.GetValueOrDefault(name))
		{ UtcNow = now };

		var rowParam = Expr.Parameter(typeof(object?[]), "row");
		var working = stage.Columns.ToList();

		var cols = new List<SqlCol>();
		foreach (var element in project.Expressions)
		{
			var (name, exprSyntax) = element.Element switch
			{
				NameReference n => (n.SimpleName, (Expression)n),
				SimpleNamedExpression { Name: NameDeclaration alias, Expression: var e } => (alias.Name.SimpleName, e),
				_ => throw new UnsupportedKqlException(
					$"project expression '{element.Element.Kind}' not supported (use a column ref or 'name = expression')"),
			};

			// A bare `Properties` COLUMN REFERENCE — alone (`project Properties`) or as the right side of a
			// projection (`project Bag = Properties`) — is the virtual bag, so it resolves to the stored column
			// that backs it, through the SAME alias the column-selection family uses (VirtualBagColumnIndex).
			// Falling through to the scalar compiler's bare-name fallback answered a bag KEY lookup instead: a
			// nullable string column named after what was asked for, NULL on every row — a silently wrong answer
			// to "give me the bag", which the user reads as "my rows have no properties".
			// EMITTED NAME: a bare reference keeps the STORED name (`project Properties` ≡ `project PropertiesJson`),
			// because the emitted shape's bag lookup is keyed on the PropertiesJson name — emitting the JSON text
			// as a column called `Properties` would make `project Properties | where Properties["k"] == …` fail
			// right after the projection that asked for the bag. `name = Properties` keeps the user's name, which
			// is what an alias means here (byte-identical to `name = PropertiesJson`, which already worked).
			// To project a KEY, `project City = Properties["city"]` remains the form.
			var bagIndex = exprSyntax is NameReference reference
				? VirtualBagColumnIndex(stage.Columns, reference.SimpleName)
				: -1;
			Expr storage;
			Type logicalType;
			var emitted = name;
			if (bagIndex >= 0)
			{
				var bag = stage.Columns[bagIndex];
				emitted = element.Element is SimpleNamedExpression ? name : bag.Name;
				logicalType = bag.ClrType;
				storage = baseCtx.ResolveColumn(bag.Name);
			}
			else
			{
				if (!TryCompileStorage(exprSyntax, storageCtx, out storage))
					return null; // never taken: TryCompileStorage THROWS on a non-translatable expr rather than returning false
				logicalType = KqlScalar.Compile(exprSyntax, new RowScalarContext(rowParam, working) { UtcNow = now }).Type;
			}
			working.Add(new KqlColumn(emitted, logicalType));
			if (!inputNames.Contains(emitted))
				defined[emitted] = storage;
			cols.Add(new(emitted, logicalType, storage));
		}

		return BuildEmittedStage(stage.Query, stage.ElementType, param, cols, distinct: false, now);
	}

	// ========================================================================================
	// COLUMN SELECTION: project-away / project-keep / project-by-names / project-rename /
	// project-reorder. All five rewrite the emitted SELECT's column list — membership, names and/or ORDER —
	// and NOTHING else: no value is computed, no row is added, dropped or SORTED (that last point is
	// project-reorder's classic misreading: it orders COLUMNS, never ROWS — pinned by a test). Each one is
	// therefore a pure SQL reshape over BuildEmittedStage, exactly like `project`, and the in-memory path
	// (order/take/top/distinct AFTER a shape change) is not involved at all. They DO change the row shape,
	// so they stay refused on the live-tail surface (IsShapeChangingOp).
	// ========================================================================================

	// A Kusto column wildcard: '*' matches any run of characters, zero or more, and '*' is the ONLY
	// wildcard — there is no '?' in a column pattern. Matching is case-INSENSITIVE, matching the house rule
	// for bare column references (ResolveColumnIndexCI): a `project-away message` that kept Message while
	// `where message == …` filtered on it would be exactly the trap that rule exists to close.
	static bool IsColumnPattern(string name) => name.Contains('*', StringComparison.Ordinal);

	internal static bool ColumnPatternMatches(string pattern, string name)
	{
		// Classic glob over '*' only: greedy walk with one backtrack point per star, no regex.
		int p = 0, n = 0, star = -1, mark = 0;
		while (n < name.Length)
		{
			if (p < pattern.Length && pattern[p] == '*')
			{
				star = p++;
				mark = n;
			}
			else if (p < pattern.Length
				&& char.ToUpperInvariant(pattern[p]) == char.ToUpperInvariant(name[n]))
			{
				p++;
				n++;
			}
			else if (star >= 0)
			{
				p = star + 1;
				n = ++mark;
			}
			else
				return false;
		}
		while (p < pattern.Length && pattern[p] == '*')
			p++;
		return p == pattern.Length;
	}

	// One column-list element → the SOURCE indices it names, in source order. A plain column name that
	// resolves to nothing is a precise error (a typo in a column list is a bug, not a filter); a wildcard
	// pattern that matches nothing is NOT — Kusto treats a pattern as a set, and an empty set is a result.
	// `opName` only feeds the error text. All five operators are column-list-only: anything that is not a
	// name or a pattern (a computed expression, a Properties path) is refused rather than half-supported.
	static List<int> MatchColumnElement(
		IReadOnlyList<KqlColumn> columns, Expression element, string opName, bool ignoreUnknownNames)
	{
		if (element is not NameReference reference)
			throw new UnsupportedKqlException(
				$"{opName}: '{element.Kind}' is not a column name or wildcard pattern "
				+ "(use e.g. 'Message' or 'session*')");

		var pattern = StorageColumnName(columns, reference.SimpleName);
		var isPattern = IsColumnPattern(pattern);
		var matches = new List<int>();
		for (var i = 0; i < columns.Count; i++)
		{
			var hit = isPattern
				? ColumnPatternMatches(pattern, columns[i].Name)
				: string.Equals(pattern, columns[i].Name, StringComparison.OrdinalIgnoreCase);
			if (hit)
				matches.Add(i);
		}

		if (matches.Count == 0 && !isPattern && !ignoreUnknownNames)
			throw new UnsupportedKqlException($"{opName}: unknown column '{pattern}'");
		return matches;
	}

	// The user-facing name of the VIRTUAL column that is not a column: `Properties`.
	// KqlSchema advertises it (so completion offers it and `where Properties["k"] == …` works) and every
	// scalar context resolves it against the stored JSON column that backs it — but an emitted shape carries
	// STORED columns, and the bag is stored as PropertiesJson (spans/metrics carry their AttributesJson under
	// that same streamed name). Without this mapping `project-away Properties` — the one thing a user reaches
	// for when the JSON blob is the noise they want gone — was the single place the advertised column did not
	// exist.
	//
	// THE RULE THAT HOLDS NOW: wherever a column NAME is resolved to the shape (a column-selection list, or a
	// bare column REFERENCE inside `project`), `Properties` is an alias for the backing column (only when the
	// current shape actually carries it, and never shadowing a real column of that name); it is not invented
	// as an emitted column. So
	//   project-away Properties      ≡ project-away PropertiesJson   → the bag is gone;
	//   project-keep Id, Properties  → [Id, PropertiesJson]           → the bag stays under its STORED name
	//   project Properties           ≡ project PropertiesJson         → the real bag text, not a column of nulls
	//     (naming it `Properties` instead would be a trap: the downstream bag lookup keys on the
	//     PropertiesJson name, so Properties["k"] would stop resolving right after the keep/projection that
	//     asked for the bag);
	//   and a later Properties["k"] resolves exactly as it does after the same PropertiesJson spelling —
	//   it fails with "Properties.<key>: input has no PropertiesJson column" once the bag is gone.
	// Bag KEYS are not aliased: `project city` reaches Properties.city through the bare-name fallback, but
	// `project-away city` has no column to drop and stays the precise unknown-column error.
	// The streamed name of the stored JSON-bag column (events' PropertiesJson, spans'/metrics'
	// AttributesJson — all three are streamed under this one name, see the root specs).
	const string PropertiesJsonColumn = "PropertiesJson";

	static string StorageColumnName(IReadOnlyList<KqlColumn> columns, string name) =>
		string.Equals(name, "Properties", StringComparison.OrdinalIgnoreCase)
			&& FindColumnIndex(columns, PropertiesJsonColumn) >= 0
			&& ResolveColumnIndexCI(columns, name) < 0 // a real column of that name still wins
			? PropertiesJsonColumn
			: name;

	// The stored bag column a bare `Properties` reference stands for, or -1 when the name is not the virtual bag
	// (or the current shape carries no bag column to point at — e.g. after a `project-keep Id`). Deliberately
	// the ONE place a caller asks "is this the virtual bag?", so `project` and the column-selection family
	// cannot drift apart again.
	// KNOWN GAP (follow-up, not this change): `distinct Properties` and `summarize … by Properties` still go
	// through the bag fallback and so still answer a bag KEY lookup — a column of nulls named after the bag.
	static int VirtualBagColumnIndex(IReadOnlyList<KqlColumn> columns, string name) =>
		StorageColumnName(columns, name) is var stored && !string.Equals(stored, name, StringComparison.Ordinal)
			? FindColumnIndex(columns, stored)
			: -1;

	// A new emitted stage over a CHOSEN subset/order of the current stage's columns: each output column
	// rides the storage expression the upstream stage already resolves for its SOURCE column (so a rename
	// changes the label and nothing else, and a datetime/timespan keeps its epoch-ms/ticks storage until
	// the single materialization conversion).
	static SqlStage EmittedColumnsStage(
		SqlStage stage, IReadOnlyList<(string Source, KqlColumn Column)> columns, DateTime now)
	{
		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);
		var cols = columns.Select(c => new SqlCol(c.Column.Name, c.Column.ClrType, ctx.ResolveColumn(c.Source))).ToList();
		return BuildEmittedStage(stage.Query, stage.ElementType, param, cols, distinct: false, now);
	}

	static SqlStage EmittedColumnsStage(SqlStage stage, IReadOnlyList<int> indexes, DateTime now) =>
		EmittedColumnsStage(stage, indexes.Select(i => (stage.Columns[i].Name, stage.Columns[i])).ToList(), now);

	// ---- project-away: every column EXCEPT the named/pattern-matched ones, in source order ----
	static SqlStage ComposeProjectAway(SqlStage stage, ProjectAwayOperator away, DateTime now)
	{
		var dropped = new HashSet<int>();
		foreach (var element in away.Expressions)
			dropped.UnionWith(MatchColumnElement(stage.Columns, element.Element, "project-away", ignoreUnknownNames: false));

		var kept = new List<int>();
		for (var i = 0; i < stage.Columns.Count; i++)
			if (!dropped.Contains(i))
				kept.Add(i);
		return EmittedColumnsStage(stage, kept, now);
	}

	// ---- project-keep / project-by-names: exactly the named/pattern-matched columns. The two differ in
	// ONE documented way each, and each difference is a doc quote:
	//   project-keep       — source order ("the order of the columns in the result is determined by their
	//                        original order in the table"); an unknown name is an error.
	//   project-by-names   — specifier order ("ordered based on the sequence in which they're specified or
	//                        matched"); unknown names are IGNORED ("column names that don't match any
	//                        existing column are safely ignored").
	// Flags rather than two copies: the rest of the machinery (patterns, emission) is identical.
	static SqlStage ComposeColumnSelection(SqlStage stage, SyntaxList<SeparatedElement<Expression>> expressions,
		string opName, DateTime now, bool specifierOrder = false, bool ignoreUnknownNames = false)
	{
		var chosen = new List<int>();
		var seen = new HashSet<int>();
		foreach (var element in expressions)
			foreach (var i in MatchColumnElement(stage.Columns, element.Element, opName, ignoreUnknownNames))
				if (seen.Add(i))
					chosen.Add(i);
		// A repeated name/overlapping pattern selects the column once — and in source order it must land
		// at its source position, not at the position of a later duplicate mention.
		if (!specifierOrder)
			chosen.Sort();
		return EmittedColumnsStage(stage, chosen, now);
	}

	// ---- project-rename new = old: the SAME columns in the SAME order, each named column relabelled in
	// place ("a table that has the columns in the same order as in an existing table, with columns
	// renamed"). The right side must be a plain column reference: project-rename RENAMES, it does not
	// compute, so `project-rename x = Level * 2` is a precise error rather than a half-rename. ----
	static SqlStage ComposeProjectRename(SqlStage stage, ProjectRenameOperator rename, DateTime now)
	{
		var renamedTo = new Dictionary<int, string>();
		foreach (var element in rename.Expressions)
		{
			if (element.Element is not SimpleNamedExpression { Name: NameDeclaration alias } named)
				throw new UnsupportedKqlException(
					$"project-rename: '{element.Element.Kind}' is not supported (use 'newName = columnName')");
			if (named.Expression is not NameReference source)
				throw new UnsupportedKqlException(
					$"project-rename: '{named.Expression.Kind}' is not a column name — project-rename only renames "
					+ "existing columns (use 'project' to compute a new one)");

			var index = ResolveColumnIndexCI(stage.Columns, StorageColumnName(stage.Columns, source.SimpleName));
			if (index < 0)
				throw new UnsupportedKqlException($"project-rename: unknown column '{source.SimpleName}'");
			renamedTo[index] = alias.Name.SimpleName;
		}

		// The resulting names must stay unique: a rename onto a column that is still there would emit two
		// columns under one name, which no downstream stage (or caller) could address.
		var finalNames = stage.Columns.Select((c, i) => renamedTo.GetValueOrDefault(i, c.Name)).ToList();
		for (var i = 0; i < finalNames.Count; i++)
			for (var j = i + 1; j < finalNames.Count; j++)
				if (string.Equals(finalNames[i], finalNames[j], StringComparison.OrdinalIgnoreCase))
					throw new UnsupportedKqlException($"project-rename: column '{finalNames[i]}' already exists");

		var cols = stage.Columns
			.Select((c, i) => (c.Name, Column: new KqlColumn(renamedTo.GetValueOrDefault(i, c.Name), c.ClrType)))
			.ToList();
		return EmittedColumnsStage(stage, cols, now);
	}

	// ---- project-reorder a, b*, c desc: COLUMN ORDER ONLY — it never sorts ROWS and never renames or
	// drops a column (that distinction is the operator's classic misreading, pinned by a test). Named /
	// pattern-matched columns come first, in the listed order; every remaining column is appended in source
	// order ("columns that aren't specified explicitly appear as the last columns of the output table").
	// The asc/desc/granny-asc/granny-desc modifier orders the columns ONE PATTERN MATCHED at the moment it
	// matched — "how to order the columns when a wildcard pattern is used": no modifier = source order,
	// asc/desc = by column name, granny-* = natural order (a20 before a100). A column matched by more than
	// one specifier lands at the FIRST one, and a plain single column name is unaffected by a modifier. ----
	static SqlStage ComposeProjectReorder(SqlStage stage, ProjectReorderOperator reorder, DateTime now)
	{
		var placed = new bool[stage.Columns.Count];
		var order = new List<int>();
		foreach (var element in reorder.Expressions)
		{
			var (expr, ordering) = element.Element switch
			{
				OrderedExpression { Expression: var e, Ordering: var o } => (e, o.AscOrDescKeyword?.Text ?? ""),
				var e => ((Expression)e, ""),
			};
			var matches = MatchColumnElement(stage.Columns, expr, "project-reorder", ignoreUnknownNames: false)
				.Where(i => !placed[i])
				.ToList();
			if (ordering.Length > 0)
				matches.Sort((x, y) => ordering switch
				{
					"asc" => string.Compare(stage.Columns[x].Name, stage.Columns[y].Name, StringComparison.OrdinalIgnoreCase),
					"desc" => string.Compare(stage.Columns[y].Name, stage.Columns[x].Name, StringComparison.OrdinalIgnoreCase),
					"granny-asc" => NaturalCompare(stage.Columns[x].Name, stage.Columns[y].Name),
					"granny-desc" => NaturalCompare(stage.Columns[y].Name, stage.Columns[x].Name),
					_ => throw new UnsupportedKqlException($"project-reorder: unsupported ordering '{ordering}'"),
				});
			foreach (var i in matches)
			{
				placed[i] = true;
				order.Add(i);
			}
		}
		for (var i = 0; i < placed.Length; i++)
			if (!placed[i])
				order.Add(i);
		return EmittedColumnsStage(stage, order, now);
	}

	// "granny" = natural order: a run of digits compares by VALUE, so a20 sorts before a100 (Kusto's own
	// documented example for granny-asc); everything else compares ordinal-ignore-case, like `asc`.
	internal static int NaturalCompare(string a, string b)
	{
		int i = 0, j = 0;
		while (i < a.Length && j < b.Length)
		{
			if (char.IsAsciiDigit(a[i]) && char.IsAsciiDigit(b[j]))
			{
				int si = i, sj = j;
				while (i < a.Length && char.IsAsciiDigit(a[i]))
					i++;
				while (j < b.Length && char.IsAsciiDigit(b[j]))
					j++;
				var da = a[si..i].TrimStart('0');
				var db = b[sj..j].TrimStart('0');
				var byValue = da.Length != db.Length ? da.Length.CompareTo(db.Length) : string.CompareOrdinal(da, db);
				if (byValue != 0)
					return byValue;
			}
			else
			{
				var byChar = char.ToUpperInvariant(a[i]).CompareTo(char.ToUpperInvariant(b[j]));
				if (byChar != 0)
					return byChar;
				i++;
				j++;
			}
		}
		return (a.Length - i).CompareTo(b.Length - j);
	}

	// ---- extend: passes ALL input columns through and appends/replaces the computed ones. An extended
	// name (incl. a replaced column) shadows the base for a later same-stage ref. ----
	static SqlStage? ComposeExtend(SqlStage stage, ExtendOperator extend, DateTime now)
	{
		var param = Expr.Parameter(stage.ElementType, "e");
		var baseCtx = stage.MakeContext(param);
		var defined = new Dictionary<string, Expr>(StringComparer.Ordinal);
		var storageCtx = new DerivedColumnContext(baseCtx, name => defined.GetValueOrDefault(name)) { UtcNow = now };

		var rowParam = Expr.Parameter(typeof(object?[]), "row");
		var columns = stage.Columns.ToList();

		foreach (var element in extend.Expressions)
		{
			if (element.Element is not SimpleNamedExpression { Name: NameDeclaration alias, Expression: var exprSyntax })
				throw new UnsupportedKqlException(
					$"extend expression '{element.Element.Kind}' not supported (use 'name = expression')");
			if (!TryCompileStorage(exprSyntax, storageCtx, out var storage))
				return null; // never taken: TryCompileStorage THROWS on a non-translatable expr rather than returning false
			var name = alias.Name.SimpleName;
			var logicalType = KqlScalar.Compile(exprSyntax, new RowScalarContext(rowParam, columns) { UtcNow = now }).Type;
			var existing = FindColumnIndex(columns, name);
			if (existing >= 0)
				columns[existing] = new KqlColumn(name, logicalType);
			else
				columns.Add(new KqlColumn(name, logicalType));
			defined[name] = storage;
		}

		var cols = columns
			.Select(col => new SqlCol(col.Name, col.ClrType, defined.GetValueOrDefault(col.Name) ?? baseCtx.ResolveColumn(col.Name)))
			.ToList();
		return BuildEmittedStage(stage.Query, stage.ElementType, param, cols, distinct: false, now);
	}

	// ---- order by / sort: ORDER BY over the stage. Keys compile over the stage context (storage domain); a
	// key that cannot be translated is REFUSED through that compile (it throws — no in-memory fallback).
	// String keys use the ordinal comparer so all providers agree (see header). Shape is unchanged. ----
	static SqlStage? ComposeOrder(SqlStage stage, SortOperator sort, DateTime now)
	{
		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);

		var keys = new List<(Expr Key, bool Desc)>();
		foreach (var element in sort.Expressions)
		{
			var (exprSyntax, desc) = SortKey(element.Element);
			if (!TryCompileStorage(exprSyntax, ctx, out var key))
				return null;
			keys.Add((key, desc));
		}

		var ordered = stage.Query;
		for (var i = 0; i < keys.Count; i++)
			ordered = DynOrderBy(ordered, stage.ElementType, Expr.Lambda(keys[i].Key, param), keys[i].Key.Type, keys[i].Desc, isThen: i > 0);
		return WithQuery(stage, ordered);
	}

	// ---- where (post shape-change): a WHERE over the composed stage. The predicate compiles over the stage
	// context (EmittedStorageScalarContext resolves the columns/bag the upstream produced), IDENTICALLY to the
	// pre-split ApplyWhere — a bag lookup rides the SAME JsonExtract the pre-split path emits (the emitted
	// stage carries the original PropertiesJson storage), so a `where Properties.<k> == …` is byte-identical
	// pre- and post-split. A non-boolean condition throws (like ApplyWhere); a predicate that cannot be
	// translated is REFUSED by construction (TryCompileStorage throws — nothing runs in memory). Shape is
	// unchanged. ----
	static SqlStage? ComposeWhere(SqlStage stage, FilterOperator filter, DateTime now)
	{
		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);
		if (!TryCompileStorage(filter.Condition, ctx, out var body))
			return null;
		if (body.Type != typeof(bool))
			throw new UnsupportedKqlException($"where condition must be boolean, got {body.Type.Name}");
		return WithQuery(stage, DynWhere(stage.Query, stage.ElementType, Expr.Lambda(body, param)));
	}

	// ---- take / limit: pure truncation. ----
	static SqlStage ComposeTake(SqlStage stage, TakeOperator take)
	{
		if (take.Expression is not LiteralExpression { LiteralValue: long n })
			throw new UnsupportedKqlException("take requires an integer literal");
		return WithQuery(stage, DynTake(stage.Query, stage.ElementType, checked((int)n)));
	}

	// ---- top N by: ORDER BY <key> + LIMIT N. Same collation/transient rules as order by. ----
	static SqlStage? ComposeTop(SqlStage stage, TopOperator top, DateTime now)
	{
		if (top.Expression is not LiteralExpression { LiteralValue: long n })
			throw new UnsupportedKqlException("top requires an integer literal count");
		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);
		var (exprSyntax, desc) = SortKey(top.ByExpression);
		if (!TryCompileStorage(exprSyntax, ctx, out var key))
			return null;
		var ordered = DynOrderBy(stage.Query, stage.ElementType, Expr.Lambda(key, param), key.Type, desc, isThen: false);
		return WithQuery(stage, DynTake(ordered, stage.ElementType, checked((int)n)));
	}

	// A sort element → (key expression, descending). Kusto default (no asc/desc) is descending.
	static (Expression Expr, bool Desc) SortKey(SyntaxNode element) => element switch
	{
		OrderedExpression { Expression: var e, Ordering: var o } => (e, !IsAscending(o)),
		_ => ((Expression)element, true),
	};

	// ---- parse (star-free literal form): the pre-SQL parse position logic, expressed in SQL via
	// substr/instr. Adds/replaces the capture columns (string), keeping every row (non-match → all captures
	// null, row retained). Promise-neutral (NO regex — literal matching only, byte-identical to the pre-SQL
	// parse for BMP text; astral chars are the one residual, see BuildParseCaptures). Composes on SqlStage; a
	// source that cannot be translated is REFUSED through its compile; pattern-shape errors (typed/regex/
	// adjacent captures) throw with the same precision as before. ----
	static SqlStage? ComposeParse(SqlStage stage, ParseOperator op, DateTime now)
	{
		if (op.Parameters.Count > 0)
			throw new UnsupportedKqlException(
				"parse: only the default simple star-free form is supported (kind=regex / kind=relaxed not supported)");

		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);
		if (!TryCompileStorage(op.Expression, ctx, out var srcExpr))
			return null;
		if (srcExpr.Type != typeof(string))
			throw new UnsupportedKqlException($"parse source must be a string column, got {srcExpr.Type.Name}");

		var segments = ParsePatternSegments(op.Patterns);
		var captures = BuildParseCaptures(srcExpr, segments);

		// Output = all input columns (passthrough) + the capture columns (string), replace-in-place on a
		// name collision — the same column shaping the pre-SQL parse produced.
		var columns = stage.Columns.ToList();
		var captureByName = new Dictionary<string, Expr>(StringComparer.Ordinal);
		foreach (var (name, value) in captures)
		{
			var existing = FindColumnIndex(columns, name);
			if (existing >= 0)
				columns[existing] = new KqlColumn(name, typeof(string));
			else
				columns.Add(new KqlColumn(name, typeof(string)));
			captureByName[name] = value;
		}

		var cols = columns
			.Select(col => new SqlCol(col.Name, col.ClrType, captureByName.GetValueOrDefault(col.Name) ?? ctx.ResolveColumn(col.Name)))
			.ToList();
		return BuildEmittedStage(stage.Query, stage.ElementType, param, cols, distinct: false, now);
	}

	// Reproduces the pre-SQL parse's exact position walk as SQL expressions: a running 0-based `pos` and a
	// `failed` flag are threaded through the segments (literal must match at pos via substr(=); a capture runs
	// up to the next literal via instr; a trailing capture takes the rest). Every capture is gated by the
	// FINAL (src != null AND NOT failed) — so any mismatch nulls ALL captures while the row is kept, as
	// before. BMP-byte-identical; the one residual is astral (SQLite instr/substr count code POINTS,
	// .NET IndexOf/Substring count UTF-16 code UNITS) — see the report.
	static List<(string Name, Expr Value)> BuildParseCaptures(Expr src, IReadOnlyList<(bool IsCapture, string Value)> segments)
	{
		var captures = new List<(string, Expr)>();
		Expr pos = Expr.Constant(0L);
		Expr failed = Expr.Constant(false);

		var i = 0;
		while (i < segments.Count)
		{
			if (!segments[i].IsCapture)
			{
				var lit = segments[i].Value;
				var here = SubstrLen(src, pos, Expr.Constant((long)lit.Length));
				failed = Expr.OrElse(failed, Expr.Not(Expr.Equal(here, Expr.Constant(lit, typeof(string)))));
				pos = Expr.Add(pos, Expr.Constant((long)lit.Length));
				i += 1;
			}
			else if (i + 1 < segments.Count)
			{
				var name = segments[i].Value;
				var lnext = segments[i + 1].Value;
				if (lnext.Length == 0)
				{
					captures.Add((name, Expr.Constant("", typeof(string)))); // pos unchanged; empty delimiter
				}
				else
				{
					var rel = InstrCall(SubstrRest(src, pos), Expr.Constant(lnext, typeof(string))); // 1-based or 0
					var relMinus1 = Expr.Subtract(rel, Expr.Constant(1L));
					captures.Add((name, SubstrLen(src, pos, relMinus1))); // text before lnext
					failed = Expr.OrElse(failed, Expr.Equal(rel, Expr.Constant(0L))); // not found → fail
					pos = Expr.Add(Expr.Add(pos, relMinus1), Expr.Constant((long)lnext.Length));
				}
				i += 2;
			}
			else
			{
				captures.Add((segments[i].Value, SubstrRest(src, pos))); // trailing capture takes the rest
				i += 1;
			}
		}

		var matched = Expr.AndAlso(Expr.NotEqual(src, Expr.Constant(null, typeof(string))), Expr.Not(failed));
		return captures
			.Select(c => (c.Item1, (Expr)Expr.Condition(matched, c.Item2, Expr.Constant(null, typeof(string)))))
			.ToList();
	}

	static readonly MethodInfo Substr3 = typeof(KqlSqlExpressions).GetMethod(nameof(KqlSqlExpressions.Substring3))!;
	static readonly MethodInfo Substr2 = typeof(KqlSqlExpressions).GetMethod(nameof(KqlSqlExpressions.Substring2))!;
	static readonly MethodInfo InstrM = typeof(KqlSqlExpressions).GetMethod(nameof(KqlSqlExpressions.Instr))!;
	static Expr SubstrLen(Expr s, Expr start, Expr len) => Expr.Call(Substr3, s, start, len);
	static Expr SubstrRest(Expr s, Expr start) => Expr.Call(Substr2, s, start);
	static Expr InstrCall(Expr s, Expr needle) => Expr.Call(InstrM, s, needle);

	// ---- mv-expand (PURE SQL, no in-memory fallback): explodes a JSON-array value to one row per element
	// via SQLite's json_each, spliced in as a raw FromSql (SQLite has no linq2db-native lateral/comma-join —
	// IsApplyJoinSupported=false). Mechanism (spec: kql-single-path-impl, fable-hardened):
	//   1. Wrap the upstream stage into a pre-explode projection whose LAST column is the guarded array text
	//      (JsonArrayText → '[]' for null/missing/scalar/object, so json_each yields 0 rows = Kusto drop).
	//   2. Render that projection to SQL+params via the PUBLIC LinqExtensions.ToSqlQuery.
	//   3. Remap the engine's OWN parameter tokens (@name → {i}, longest-first — never a value-regex; SQL
	//      literals are always parameterized, so no user content is rewritten) and pass the DataParameter
	//      instances straight to FromSql (linq2db owns DbParameter creation/typing).
	//   4. Splice via a CTE that RENAMES columns positionally — `WITH sub(C0..Cn) AS (upstream)` — immune to
	//      linq2db's non-deterministic inner aliases, so `sub.C{arrayOrdinal}` is deterministic. The whole
	//      thing is SELF-PARENTHESIZED: linq2db appends the FromSql body after FROM WITHOUT wrapping it, and a
	//      bare leading WITH there is a syntax error — `( WITH … )` is a valid SQLite subquery and composes.
	//   5. json_each over the array; each element renders via je.type (bool/null EXACT; numbers canonicalize
	//      through CAST(je.value AS TEXT) per the accepted kql-numeric-semantics promise). The exploded scalar
	//      REPLACES the array column in-place (bare-column target) or APPENDS a new column (Properties target),
	//      matching the pre-SQL mv-expand's output shape. Wrapped via MakeEmittedStage so it composes in SQL
	//      (mv-expand | summarize/order/project stays one query — linq2db nests the FromSql as a derived table).
	// NEVER returns null for a supported target (mv-expand is pure SQL everywhere now); unsupported forms
	// (multi-column / to typeof / row limit / parameters) throw with the same precision as the pre-SQL op.
	static SqlStage ComposeMvExpand(SqlStage stage, MvExpandOperator op, KqlDialect dialect, DateTime now)
	{
		if (op.Parameters.Count > 0)
			throw new UnsupportedKqlException("mv-expand parameters (bagexpansion / with_itemindex) not supported");
		if (op.RowLimitClause is not null)
			throw new UnsupportedKqlException("mv-expand row limit not supported");
		if (op.Expressions.Count != 1)
			throw new UnsupportedKqlException("mv-expand supports exactly one column");
		if (op.Expressions[0].Element is not MvExpandExpression mve)
			throw new UnsupportedKqlException("mv-expand supports a column or Properties.<key>");
		if (mve.ToTypeOf is not null)
			throw new UnsupportedKqlException("mv-expand 'to typeof(...)' not supported (elements are string-typed)");

		var param = Expr.Parameter(stage.ElementType, "e");
		var ctx = stage.MakeContext(param);
		var (outName, targetIndex, valueExpr) = ResolveMvArraySource(stage, ctx, mve.Expression);

		// pre-explode projection: every stage column (passthrough, C0..C{n-1}) + the guarded array text
		// (C{n}). The extra column is the ONLY json_each source; it is always '[]' or a valid JSON array.
		var arrExpr = Expr.Call(JsonArrayTextMethod, Expr.Convert(valueExpr, typeof(object)));
		var subCols = stage.Columns
			.Select(c => new SqlCol(c.Name, c.ClrType, ctx.ResolveColumn(c.Name)))
			.Append(new SqlCol("__mvarr", typeof(string), arrExpr))
			.ToList();
		var pre = BuildEmittedStage(stage.Query, stage.ElementType, param, subCols, distinct: false, now);
		var arrayOrdinal = stage.Columns.Count; // the guarded array text is the last projected column

		// upstream SQL + params (PUBLIC ToSqlQuery, reflective over the runtime emitted row type). The shared
		// renderer handles the brace escaping a raw string literal would otherwise lose (see RenderSubquery).
		var (upstreamSql, pars) = RenderSubquery(ToSqlQueryReflective(pre.Query));

		// OUTPUT columns: the exploded scalar (Elem) REPLACES the array column in-place, or APPENDS after all
		// passthrough columns. Passthrough carries its sub storage type + original logical type; Elem is string.
		// The element expression is per-dialect (SQLite json_each je.type/je.value vs DuckDB je.value).
		var elemSql = dialect.ElementSql("je");
		var outCols = new List<(string Name, Type Logical, Type Storage, string Sql)>();
		for (var i = 0; i < stage.Columns.Count; i++)
			outCols.Add(i == targetIndex
				? (outName, typeof(string), typeof(string), elemSql)
				: (stage.Columns[i].Name, stage.Columns[i].ClrType, subCols[i].Storage.Type, $"sub.C{i}"));
		if (targetIndex < 0)
			outCols.Add((outName, typeof(string), typeof(string), elemSql));

		var cteCols = string.Join(", ", Enumerable.Range(0, subCols.Count).Select(i => "C" + i));
		var selectList = string.Join(", ", outCols.Select((c, j) => $"{c.Sql} AS C{j}"));
		var explodeFrom = dialect.ArrayExplodeFrom($"sub.C{arrayOrdinal}", "je");
		var mvSql = $"( WITH sub({cteCols}) AS ( {upstreamSql} ) SELECT {selectList} FROM sub, {explodeFrom} )";

		var outRowType = EmitRowType(outCols.Select((c, j) => ($"C{j}", c.Storage)).ToList());
		var dc = ((LinqToDB.Internal.Linq.IExpressionQuery)pre.Query).DataContext;
		var query = FromSqlReflective(outRowType, dc, mvSql, pars);
		return MakeEmittedStage(query, outRowType, outCols.Select(c => (c.Name, c.Logical)).ToList(), now);
	}

	// Resolves the mv-expand target to (output name, existing-column index or -1, array-value storage expr) —
	// the SQL analog of the pre-SQL mv-expand target resolution: a bare name that IS a column explodes it in
	// place; otherwise (and the Properties.<key> / Properties["key"] forms) it reads the property and appends a
	// new column named after the leaf.
	static (string OutName, int TargetIndex, Expr Value) ResolveMvArraySource(SqlStage stage, ScalarContext ctx, Expression expr)
	{
		switch (expr)
		{
			case NameReference n:
				{
					var idx = ResolveColumnIndexCI(stage.Columns, n.SimpleName);
					return idx >= 0
						? (stage.Columns[idx].Name, idx, ctx.ResolveColumn(n.SimpleName))
						: (n.SimpleName, -1, ctx.ResolveProperties(n.SimpleName));
				}
			case PathExpression p when IsPropertiesPath(p, out var key):
				return (key, -1, ctx.ResolveProperties(key));
			case ElementExpression el when IsPropertiesIndex(el, out var idxKey):
				return (idxKey, -1, ctx.ResolveProperties(idxKey));
			default:
				throw new UnsupportedKqlException("mv-expand supports a column, Properties.<key>, or Properties[\"key\"]");
		}
	}

	// The SQL parameter TOKEN for a DataParameter — linq2db names them without the '@' marker in the metadata
	// but WITH it in the SQL text, so the replaceable token is '@' + Name (unless already prefixed).
	static string ParamToken(LinqToDB.Data.DataParameter p) =>
		p.Name!.StartsWith('@') ? p.Name! : "@" + p.Name;

	static readonly MethodInfo JsonArrayTextMethod =
		typeof(KqlSqlExpressions).GetMethod(nameof(KqlSqlExpressions.JsonArrayText))!;

	// PUBLIC LinqExtensions.ToSqlQuery<T>(IQueryable<T>, SqlGenerationOptions) — invoked reflectively because
	// the pre-explode element type is a runtime-emitted DynRow (no compile-time T).
	static readonly MethodInfo ToSqlQueryOpen = typeof(LinqExtensions).GetMethods()
		.Single(m => m.Name == nameof(LinqExtensions.ToSqlQuery) && m.IsGenericMethodDefinition
			&& m.GetGenericArguments().Length == 1 && m.GetParameters().Length == 2
			&& m.GetParameters()[0].ParameterType.IsGenericType
			&& m.GetParameters()[0].ParameterType.GetGenericTypeDefinition() == typeof(IQueryable<>));

	// INLINE every parameter into the rendered text. This is what makes the seam safe for user data: FromSql
	// parses the statement with .NET COMPOSITE-FORMAT rules as soon as it has ANY parameter to bind (measured:
	// zero parameters → braces pass through verbatim; one parameter → the whole text is AppendFormat't, so a
	// literal `{OrderId}` from a log message throws FormatException and a `{0}` silently binds a parameter).
	// Inlining means no parameter, hence no format pass, hence braces are plain data — and it is also the only
	// form that stays correct when seams NEST (an inner seam's text is re-emitted by the outer one; were the
	// inner text escaped for a parse, the outer parse would consume the escape and corrupt the value).
	static readonly LinqToDB.SqlGenerationOptions InlineParameters = new() { InlineParameters = true };

	static LinqToDB.QuerySql ToSqlQueryReflective(IQueryable query) =>
		(LinqToDB.QuerySql)ToSqlQueryOpen.MakeGenericMethod(query.ElementType).Invoke(null, [query, InlineParameters])!;

	// PUBLIC DataExtensions.FromSql<TEntity>(IDataContext, RawSqlString, params object?[]) — reflective over
	// the runtime output row type; the DataParameter instances ride the params array so linq2db owns typing.
	static readonly MethodInfo FromSqlOpen = typeof(DataExtensions).GetMethods()
		.Single(m => m.Name == nameof(DataExtensions.FromSql) && m.IsGenericMethodDefinition
			&& m.GetGenericArguments().Length == 1 && m.GetParameters().Length == 3
			&& m.GetParameters()[1].ParameterType == typeof(RawSqlString));

	static IQueryable FromSqlReflective(Type rowType, LinqToDB.IDataContext dc, string sql, IReadOnlyList<LinqToDB.Data.DataParameter> pars)
	{
		RawSqlString raw = sql;
		var args = pars.Cast<object?>().ToArray();
		return (IQueryable)FromSqlOpen.MakeGenericMethod(rowType).Invoke(null, [dc, raw, args])!;
	}

	// Renders a composed subquery for FromSql. Every value is ALREADY inlined (see InlineParameters), so there is
	// no placeholder to bind and no composite-format pass: braces that came into the SQL as user data (a string
	// literal from a `where`) reach the database verbatim, and a nested seam's text is re-emitted unchanged.
	// The DataParameter list is threaded through anyway so a caller that ever hands over a rendered WITH
	// parameters keeps them bindable (the token remap is what FromSql's `{i}` form expects).
	// EVERY FromSql seam goes through here (mv-expand, the window pre-stage, the no-`by` summarize/count re-root).
	static (string Sql, IReadOnlyList<LinqToDB.Data.DataParameter> Parameters) RenderSubquery(LinqToDB.QuerySql qsql)
	{
		var sql = qsql.Sql;
		foreach (var i in Enumerable.Range(0, qsql.Parameters.Count).OrderByDescending(i => ParamToken(qsql.Parameters[i]).Length))
			sql = sql.Replace(ParamToken(qsql.Parameters[i]), "{" + i + "}", StringComparison.Ordinal);
		return (sql, qsql.Parameters);
	}

	// Whether the query is ALREADY rooted on raw SQL (a FromSql seam): it is opaque for free, so there is no need
	// to wrap it again (avoids needless nesting depth; correctness does not depend on it — the text is never
	// format-parsed, see InlineParameters).
	static bool HasRawSqlRoot(IQueryable query)
	{
		var finder = new RawSqlRootFinder();
		finder.Visit(query.Expression);
		return finder.Found;
	}

	sealed class RawSqlRootFinder : System.Linq.Expressions.ExpressionVisitor
	{
		public bool Found { get; private set; }

		protected override System.Linq.Expressions.Expression VisitMethodCall(System.Linq.Expressions.MethodCallExpression node)
		{
			if (node.Method.DeclaringType == typeof(DataExtensions) && node.Method.Name == nameof(DataExtensions.FromSql))
			{
				Found = true;
				return node;
			}
			return Found ? node : base.VisitMethodCall(node);
		}
	}

	// Re-roots a freshly composed (single-row) subquery as an OPAQUE SQL source: ToSqlQuery → a CTE with a
	// POSITIONAL column list → FromSql. Two jobs, both load-bearing:
	//  - OPAQUENESS: the following operators must compose over a SUBQUERY rather than fold into the aggregate
	//    expression. Without it a row-CONSUMING follow-up reads the aggregate itself — `events | count | count`
	//    answered 4 (the table's row count) instead of 1, and `count | summarize count()` the same.
	//  - SET-OPERATION SAFETY: linq2db's builder throws while merging a custom aggregate's projection behind a
	//    UNION ALL (make_list / approximate dcount); with the aggregate behind a subquery both sides are plain.
	static IQueryable ReRootAsSubquery(IQueryable query, Type rowType, int columnCount)
	{
		// Already a raw-SQL stage: opaque for free, so skip the extra nesting (see HasRawSqlRoot).
		if (HasRawSqlRoot(query))
			return query;
		var (sql, pars) = RenderSubquery(ToSqlQueryReflective(query));
		// The CTE column list pins the output NAMES: a bare aggregate renders without an alias (`SELECT COUNT(*)`),
		// which would leave FromSql nothing to map onto the row type.
		var cteCols = string.Join(", ", Enumerable.Range(0, columnCount).Select(i => "C" + i));
		var dc = ((LinqToDB.Internal.Linq.IExpressionQuery)query).DataContext;
		return FromSqlReflective(rowType, dc, $"( WITH sub({cteCols}) AS ( {sql} ) SELECT {cteCols} FROM sub )", pars);
	}

	// ---- join (SQL): the pre-SQL row-by-row join semantics, expressed as a SQL join on the composable
	// SqlStage. All kinds compose in SQL: kind=inner (Queryable.Join, no dedup), kind=innerunique (left
	// window-dedup then inner join), kind=leftouter (GroupJoin+SelectMany+DefaultIfEmpty), kind=leftsemi /
	// kind=leftanti (EXISTS over the right side, LEFT columns only). A bare join (no
	// kind=) resolves to `defaultKind` — Inner by default (spec kql-join-default-inner), a deliberate
	// deviation from Kusto's innerunique default; the knob rides through KqlTranslationOptions.DefaultJoinKind.
	// The right side is compiled to a SqlStage via sqlRunSub; if it isn't fully SQL, ComposeJoin returns null
	// and the operator is refused as unsupported — there is no in-memory fallback to fall back TO. Null join
	// keys never match (KQL): inner pre-filters BOTH sides' null keys (also aligns
	// EnumerableQuery with SQL, which would otherwise match null==null); leftouter/semi/anti filter ONLY the
	// right (left null-key rows survive via DefaultIfEmpty, never matching a filtered right), and for
	// leftsemi/leftanti that same rule decides the row: a null left key has NO match, so it is dropped by
	// leftsemi and RETURNED by leftanti (Kusto: a null key never matches — it is not an error, it is a
	// non-match; filtering the left side too would silently lose those rows from leftanti). ----
	static SqlStage? ComposeJoin(SqlStage left, JoinOperator op, DateTime now, SqlSubqueryRunner sqlRunSub, KqlJoinDefault defaultJoinKind)
	{
		var kind = ParseJoinKind(op.Parameters, "join", MapJoinDefault(defaultJoinKind));
		if (op.ConditionClause is not JoinOnClause onClause)
			throw new UnsupportedKqlException("join requires an 'on' clause with equality key(s)");
		var right = sqlRunSub(op.Expression, "join");
		if (right is null)
			return null;
		return kind switch
		{
			// innerunique (Kusto's default, but requestable here): dedup the LEFT by key first, then inner join.
			JoinKind.InnerUnique => BuildInnerJoin(left, right, onClause, "join", now, dedupLeft: true),
			JoinKind.Inner => BuildInnerJoin(left, right, onClause, "join", now, dedupLeft: false),
			JoinKind.LeftOuter => BuildLeftOuterJoin(left, right, onClause, "join", excludeRightKeys: false, now),
			// leftsemi / leftanti: LEFT rows that DO / DON'T have a match, projected LEFT columns only, each
			// left row at most once (EXISTS, not a join — duplicate right keys cannot duplicate a left row).
			JoinKind.LeftSemi => BuildSemiAntiJoin(left, right, onClause, "join", anti: false, now),
			JoinKind.LeftAnti => BuildSemiAntiJoin(left, right, onClause, "join", anti: true, now),
			_ => null,
		};
	}

	// Maps the public join-default knob to the internal JoinKind used for a bare (kind-less) join.
	static JoinKind MapJoinDefault(KqlJoinDefault d) =>
		d == KqlJoinDefault.InnerUnique ? JoinKind.InnerUnique : JoinKind.Inner;

	// lookup = leftouter enrichment with the right KEY columns dropped from the output (they equal the left
	// keys). Reuses the leftouter machinery with excludeRightKeys=true.
	static SqlStage? ComposeLookup(SqlStage left, LookupOperator op, DateTime now, SqlSubqueryRunner sqlRunSub)
	{
		if (op.Parameters.Count > 0)
			throw new UnsupportedKqlException("lookup parameters not supported (lookup is always a leftouter enrichment)");
		if (op.LookupClause is not JoinOnClause onClause)
			throw new UnsupportedKqlException("lookup requires an 'on' clause with equality key(s)");
		var right = sqlRunSub(op.Expression, "lookup");
		if (right is null)
			return null;
		return BuildLeftOuterJoin(left, right, onClause, "lookup", excludeRightKeys: true, now);
	}

	// Resolves the on-clause into per-key (left expr over lParam, right expr over rKeyParam, right column
	// index). Same forms as ResolveJoinKeys: `on Col` and `on $left.A == $right.B`. Numeric keys widen to a
	// common type; an incompatible cross-kind pair → null (never matches, per Kusto's same-typed-key rule).
	static List<(Expr L, Expr R, int RightCol)>? ResolveJoinKeysSql(
		JoinOnClause onClause, SqlStage left, ScalarContext lctx, SqlStage right, ScalarContext rctx, string opName)
	{
		var keys = new List<(Expr, Expr, int)>();
		foreach (var element in onClause.Expressions)
		{
			string leftName, rightName;
			switch (element.Element)
			{
				case NameReference n:
					leftName = rightName = n.SimpleName;
					break;
				case BinaryExpression { Kind: SyntaxKind.EqualExpression, Left: var lhs, Right: var rhs }:
					var a = DollarRef(lhs);
					var b = DollarRef(rhs);
					if (a is null || b is null || a.Value.IsLeft == b.Value.IsLeft)
						throw new UnsupportedKqlException(
							$"{opName} on: an equality must be '$left.col == $right.col' (got an unsupported on-clause)");
					(leftName, rightName) = a.Value.IsLeft ? (a.Value.Column, b.Value.Column) : (b.Value.Column, a.Value.Column);
					break;
				default:
					throw new UnsupportedKqlException(
						$"{opName} on: only equality on column names is supported (col or $left.col == $right.col), got '{element.Element.Kind}'");
			}
			var lk = lctx.ResolveColumn(leftName);
			var rk = rctx.ResolveColumn(rightName);
			var common = UnifyKeyType(lk.Type, rk.Type);
			if (common is null)
				return null;
			keys.Add((Coerce(lk, common), Coerce(rk, common), ResolveColumnIndexCI(right.Columns, rightName)));
		}
		if (keys.Count == 0)
			throw new UnsupportedKqlException($"{opName} requires at least one 'on' key");
		return keys;
	}

	// inner (dedupLeft=false) or innerunique (dedupLeft=true — dedup the LEFT by key, keeping the first row
	// per key, via GroupBy(key).Select(g => OrderBy(identity).First()); linq2db translates that to a
	// ROW_NUMBER() OVER (PARTITION BY key ORDER BY identity)=1 dedup and EnumerableQuery keeps the same
	// first-in-input-order row, so both providers agree — and that is the row Kusto's innerunique keeps (its
	// first-encountered row per key). The explicit identity order is REQUIRED — a bare First() picks
	// arbitrarily over real SQLite, see DedupByKey).
	static SqlStage? BuildInnerJoin(SqlStage left, SqlStage right, JoinOnClause onClause, string opName, DateTime now, bool dedupLeft)
	{
		var lParam = Expr.Parameter(left.ElementType, "l");
		var lctx = left.MakeContext(lParam);
		var rParam = Expr.Parameter(right.ElementType, "r");
		var rctx = right.MakeContext(rParam);

		var keys = ResolveJoinKeysSql(onClause, left, lctx, right, rctx, opName);
		if (keys is null)
			return null;

		// Pre-filter null keys on BOTH sides (a null key never matches; also aligns EnumerableQuery with SQL).
		var leftQ = FilterNonNullKeys(left.Query, left.ElementType, lParam, keys.Select(k => k.L).ToList());
		var rightQ = FilterNonNullKeys(right.Query, right.ElementType, rParam, keys.Select(k => k.R).ToList());

		var keyType = EmitRowType(keys.Select((k, i) => ($"K{i}", k.L.Type)).ToList());
		var leftKey = Expr.Lambda(KeyInit(keyType, keys.Select(k => k.L)), lParam);
		var rightKey = Expr.Lambda(KeyInit(keyType, keys.Select(k => k.R)), rParam);

		if (dedupLeft)
		{
			// innerunique keeps ONE left row per key. Tie-break ascending by the left's identity/first
			// column (= insertion order for the seeded record, so it matches Kusto's first-encountered
			// per key) to make the pick DETERMINISTIC on both providers — a bare First() over SQLite is
			// otherwise an arbitrary row per key.
			var tieBreak = Expr.Lambda(lctx.ResolveColumn(left.Columns[0].Name), lParam);
			leftQ = DedupByKey(leftQ, left.ElementType, keyType, leftKey, tieBreak);
		}

		var outCols = BuildJoinColumns(left, lctx, lParam, right, rctx, rParam, new HashSet<int>(), rightNullable: false);
		var resultType = EmitRowType(outCols.Select((c, i) => ($"C{i}", c.Storage.Type)).ToList());
		var resultSel = Expr.Lambda(
			Expr.MemberInit(Expr.New(resultType),
				outCols.Select((c, i) => (MemberBinding)Expr.Bind(resultType.GetProperty($"C{i}")!, c.Storage)).ToArray()),
			lParam, rParam);

		var joined = DynJoin(leftQ, rightQ, left.ElementType, right.ElementType, keyType, resultType, leftKey, rightKey, resultSel);
		return MakeEmittedStage(joined, resultType, outCols.Select(c => (c.Name, c.LogicalType)).ToList(), now);
	}

	// leftsemi / leftanti: the "what is MISSING" questions ("services with no errors in 24h", "traces with no
	// spans"). Both project the LEFT columns ONLY and emit each left row AT MOST ONCE — the match is decided
	// by an EXISTS subquery over the right side (Queryable.Any), so a right side with duplicate keys can
	// neither duplicate nor swallow a left row, and no identity column / dedup pass is needed.
	// Null keys follow the documented Kusto rule (a null key never matches), so a left null-key row counts as
	// UNMATCHED: absent from leftsemi, PRESENT in leftanti. Only the RIGHT side's null keys are pre-filtered
	// (the leftouter rule) — filtering the left side too would silently drop those rows from leftanti.
	static SqlStage? BuildSemiAntiJoin(SqlStage left, SqlStage right, JoinOnClause onClause, string opName, bool anti, DateTime now)
	{
		var lParam = Expr.Parameter(left.ElementType, "l");
		var lctx = left.MakeContext(lParam);
		var rParam = Expr.Parameter(right.ElementType, "r");
		var rctx = right.MakeContext(rParam);

		var keys = ResolveJoinKeysSql(onClause, left, lctx, right, rctx, opName);
		if (keys is null)
			return null;

		var rightQ = FilterNonNullKeys(right.Query, right.ElementType, rParam, keys.Select(k => k.R).ToList());

		// The EXISTS predicate: $left key(s) == $right key(s) — the left exprs ride in from the outer lambda.
		Expr? match = null;
		foreach (var k in keys)
		{
			var eq = Expr.Equal(k.L, k.R);
			match = match is null ? eq : Expr.AndAlso(match, eq);
		}
		var anyMethod = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Any" && m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments()[0].GetGenericArguments().Length == 2)
			.MakeGenericMethod(right.ElementType);
		var hasMatch = Expr.Call(anyMethod, Expr.Constant(rightQ), Expr.Quote(Expr.Lambda(match!, rParam)));

		var pred = anti ? (Expr)Expr.Not(hasMatch) : hasMatch;
		var filtered = DynWhere(left.Query, left.ElementType, Expr.Lambda(pred, lParam));

		// LEFT columns only — no right column (and no collision suffix) reaches the output.
		var outCols = left.Columns.Select(c => new SqlCol(c.Name, c.ClrType, lctx.ResolveColumn(c.Name))).ToList();
		return BuildEmittedStage(filtered, left.ElementType, lParam, outCols, distinct: false, now);
	}

	// leftouter via GroupJoin + SelectMany + DefaultIfEmpty (probe C). Left columns are flattened into an
	// emitted Holder (so the final projection reads them from h, not the join-time left param); the right
	// element `r` is null for an unmatched left (DefaultIfEmpty), so right columns are null-guarded
	// (`r != null ? storage : null`) and widened to nullable. Only RIGHT null keys are filtered.
	static SqlStage? BuildLeftOuterJoin(SqlStage left, SqlStage right, JoinOnClause onClause, string opName, bool excludeRightKeys, DateTime now)
	{
		var lParam = Expr.Parameter(left.ElementType, "l");
		var lctx = left.MakeContext(lParam);
		var rKeyParam = Expr.Parameter(right.ElementType, "rk");
		var rKeyCtx = right.MakeContext(rKeyParam);

		var keys = ResolveJoinKeysSql(onClause, left, lctx, right, rKeyCtx, opName);
		if (keys is null)
			return null;

		var rightQ = FilterNonNullKeys(right.Query, right.ElementType, rKeyParam, keys.Select(k => k.R).ToList());

		var keyType = EmitRowType(keys.Select((k, i) => ($"K{i}", k.L.Type)).ToList());
		var leftKey = Expr.Lambda(KeyInit(keyType, keys.Select(k => k.L)), lParam);
		var rightKey = Expr.Lambda(KeyInit(keyType, keys.Select(k => k.R)), rKeyParam);

		// GroupJoin: (l, g) => new Holder { C0..=left storages, G=g }.
		var leftStorages = left.Columns.Select(c => lctx.ResolveColumn(c.Name)).ToList();
		var enumRight = typeof(IEnumerable<>).MakeGenericType(right.ElementType);
		var holderType = EmitRowType(
			leftStorages.Select((s, i) => ($"C{i}", s.Type)).Append(("G", enumRight)).ToList());
		var gParam = Expr.Parameter(enumRight, "g");
		var holderInit = Expr.MemberInit(Expr.New(holderType),
			leftStorages.Select((s, i) => (MemberBinding)Expr.Bind(holderType.GetProperty($"C{i}")!, s))
				.Append((MemberBinding)Expr.Bind(holderType.GetProperty("G")!, gParam)).ToArray());
		var grouped = DynGroupJoin(left.Query, rightQ, left.ElementType, right.ElementType, keyType, holderType,
			leftKey, rightKey, Expr.Lambda(holderInit, lParam, gParam));

		// SelectMany: h => h.G.DefaultIfEmpty(), (h, r) => new Result { left from h.Ci, right null-guarded }.
		var hParam = Expr.Parameter(holderType, "h");
		var collectionSel = Expr.Lambda(Expr.Call(EnumM("DefaultIfEmpty", 1, right.ElementType), Expr.Property(hParam, "G")), hParam);

		var hParam2 = Expr.Parameter(holderType, "h");
		var rParam = Expr.Parameter(right.ElementType, "r");
		var rCtx = right.MakeContext(rParam);
		var rNotNull = Expr.NotEqual(rParam, Expr.Constant(null, right.ElementType));

		var outCols = new List<(string Name, Type Logical, Expr Storage)>();
		var used = new HashSet<string>(StringComparer.Ordinal);
		for (var i = 0; i < left.Columns.Count; i++)
		{
			used.Add(left.Columns[i].Name);
			outCols.Add((left.Columns[i].Name, left.Columns[i].ClrType, Expr.Property(hParam2, $"C{i}")));
		}
		var excluded = excludeRightKeys ? keys.Select(k => k.RightCol).Where(x => x >= 0).ToHashSet() : [];
		for (var j = 0; j < right.Columns.Count; j++)
		{
			if (excluded.Contains(j))
				continue;
			var baseName = right.Columns[j].Name;
			var name = baseName;
			var n = 1;
			while (!used.Add(name))
				name = baseName + n++;
			var storage = rCtx.ResolveColumn(right.Columns[j].Name);
			var nt = NullableType(storage.Type);
			var guarded = Expr.Condition(rNotNull, Coerce(storage, nt), Expr.Constant(null, nt));
			outCols.Add((name, NullableType(right.Columns[j].ClrType), guarded));
		}

		var resultType = EmitRowType(outCols.Select((c, i) => ($"C{i}", c.Storage.Type)).ToList());
		var resultSel = Expr.Lambda(
			Expr.MemberInit(Expr.New(resultType),
				outCols.Select((c, i) => (MemberBinding)Expr.Bind(resultType.GetProperty($"C{i}")!, c.Storage)).ToArray()),
			hParam2, rParam);
		var joined = DynSelectMany(grouped, holderType, right.ElementType, resultType, collectionSel, resultSel);
		return MakeEmittedStage(joined, resultType, outCols.Select(c => (c.Name, c.Logical)).ToList(), now);
	}

	// left columns verbatim, then right columns (minus excluded), renamed <name>N on a collision with an
	// already-present name — mirrors BuildJoinColumns. Storage exprs are over lParam (left) / rParam (right).
	static List<SqlCol> BuildJoinColumns(SqlStage left, ScalarContext lctx, ParamExpr lParam, SqlStage right, ScalarContext rctx, ParamExpr rParam, ISet<int> excludeRight, bool rightNullable)
	{
		var cols = new List<SqlCol>();
		var used = new HashSet<string>(StringComparer.Ordinal);
		foreach (var c in left.Columns)
		{
			used.Add(c.Name);
			cols.Add(new SqlCol(c.Name, c.ClrType, lctx.ResolveColumn(c.Name)));
		}
		for (var i = 0; i < right.Columns.Count; i++)
		{
			if (excludeRight.Contains(i))
				continue;
			var baseName = right.Columns[i].Name;
			var name = baseName;
			var n = 1;
			while (!used.Add(name))
				name = baseName + n++;
			var logical = rightNullable ? NullableType(right.Columns[i].ClrType) : right.Columns[i].ClrType;
			var storage = rctx.ResolveColumn(right.Columns[i].Name);
			if (rightNullable)
				storage = Expr.Convert(storage, NullableType(storage.Type));
			cols.Add(new SqlCol(name, logical, storage));
		}
		return cols;
	}

	// The nullable form of a value type (int→int?), passing reference/already-nullable types through.
	static Type NullableType(Type t) =>
		t.IsValueType && !KqlScalar.IsNullable(t) ? typeof(Nullable<>).MakeGenericType(t) : t;

	// A common CLR type for a left/right key pair, or null when incompatible (cross-kind → never matches).
	// Same type passes through; numerics widen (integral→long, real→double) so equal keys match cross-CLR-type.
	static Type? UnifyKeyType(Type l, Type r)
	{
		if (l == r)
			return l;
		var nl = KqlScalar.NonNullable(l);
		var nr = KqlScalar.NonNullable(r);
		if (KqlScalar.IsNumericType(nl) && KqlScalar.IsNumericType(nr))
			return nl == typeof(double) || nl == typeof(float) || nr == typeof(double) || nr == typeof(float)
				? typeof(double)
				: typeof(long);
		return null;
	}

	static Expr Coerce(Expr e, Type t) => e.Type == t ? e : Expr.Convert(e, t);

	static Expr KeyInit(Type keyType, IEnumerable<Expr> parts) =>
		Expr.MemberInit(Expr.New(keyType),
			parts.Select((p, i) => (MemberBinding)Expr.Bind(keyType.GetProperty($"K{i}")!, p)).ToArray());

	// Filters a side to rows whose (nullable) key components are all non-null (KQL: null keys never match).
	static IQueryable FilterNonNullKeys(IQueryable query, Type elemType, ParamExpr param, IReadOnlyList<Expr> keyExprs)
	{
		Expr? pred = null;
		foreach (var k in keyExprs)
		{
			if (k.Type.IsValueType && !KqlScalar.IsNullable(k.Type))
				continue; // a non-nullable value type is never null
			var notNull = Expr.NotEqual(k, Expr.Constant(null, k.Type));
			pred = pred is null ? notNull : Expr.AndAlso(pred, notNull);
		}
		return pred is null ? query : DynWhere(query, elemType, Expr.Lambda(pred, param));
	}

	static IQueryable DynWhere(IQueryable source, Type elementType, LambdaExpr predicate)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Where" && m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments()[0].GetGenericArguments().Length == 2)
			.MakeGenericMethod(elementType);
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression, Expr.Quote(predicate)));
	}

	static IQueryable DynJoin(IQueryable outer, IQueryable inner, Type outerT, Type innerT, Type keyT, Type resultT,
		LambdaExpr outerKey, LambdaExpr innerKey, LambdaExpr resultSel)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Join" && m.GetParameters().Length == 5 && m.GetGenericArguments().Length == 4)
			.MakeGenericMethod(outerT, innerT, keyT, resultT);
		return outer.Provider.CreateQuery(Expr.Call(method,
			outer.Expression, Expr.Constant(inner), Expr.Quote(outerKey), Expr.Quote(innerKey), Expr.Quote(resultSel)));
	}

	// innerunique left dedup: GroupBy(key).Select(g => g.OrderBy(tieBreak).First()) — one row per key,
	// keeping the FIRST in `tieBreak` order. The explicit order is essential over real SQLite: a bare
	// g.First() has no ORDER BY, so linq2db's ROW_NUMBER window (and SQLite's scan) pick an ARBITRARY row
	// per key, diverging from Kusto/KustoLoco. Ordering ascending by the input's identity/first column
	// (= insertion order for the seeded record) makes both providers keep Kusto's first-encountered left
	// row per key. linq2db translates this to ROW_NUMBER() OVER (PARTITION BY key ORDER BY tieBreak)=1.
	static IQueryable DedupByKey(IQueryable query, Type elementType, Type keyType, LambdaExpr keySelector, LambdaExpr tieBreak)
	{
		var grouped = DynGroupBy(query, elementType, keyType, keySelector);
		var groupingType = typeof(IGrouping<,>).MakeGenericType(keyType, elementType);
		var g = Expr.Parameter(groupingType, "g");
		// g.OrderBy(tieBreak) — Enumerable.OrderBy over the grouping (IEnumerable<elementType>), then First().
		var ordered = Expr.Call(EnumOrderBy(elementType, tieBreak.Body.Type), g, tieBreak);
		var first = Expr.Lambda(Expr.Call(EnumM("First", 1, elementType), ordered), g);
		return DynSelect(grouped, groupingType, elementType, first);
	}

	// Enumerable.OrderBy<TSource, TKey>(IEnumerable<TSource>, Func<TSource, TKey>) — the 2-arg (no-comparer)
	// overload; the inner selector rides as a Func lambda (these run inside a Queryable GROUP BY projection,
	// so linq2db translates them and EnumerableQuery evaluates them in-memory).
	static MethodInfo EnumOrderBy(Type source, Type key) =>
		typeof(Enumerable).GetMethods()
			.Single(m => m.Name == "OrderBy" && m.IsGenericMethodDefinition && m.GetGenericArguments().Length == 2
				&& m.GetParameters().Length == 2)
			.MakeGenericMethod(source, key);

	static IQueryable DynGroupJoin(IQueryable outer, IQueryable inner, Type outerT, Type innerT, Type keyT, Type resultT,
		LambdaExpr outerKey, LambdaExpr innerKey, LambdaExpr resultSel)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "GroupJoin" && m.GetParameters().Length == 5 && m.GetGenericArguments().Length == 4)
			.MakeGenericMethod(outerT, innerT, keyT, resultT);
		return outer.Provider.CreateQuery(Expr.Call(method,
			outer.Expression, Expr.Constant(inner), Expr.Quote(outerKey), Expr.Quote(innerKey), Expr.Quote(resultSel)));
	}

	// SelectMany(source, collectionSelector: Func<TSource, IEnumerable<TColl>>, resultSelector: Func<TSource, TColl, TResult>).
	static IQueryable DynSelectMany(IQueryable source, Type sourceT, Type collT, Type resultT, LambdaExpr collectionSel, LambdaExpr resultSel)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "SelectMany" && m.GetParameters().Length == 3 && m.GetGenericArguments().Length == 3
				&& m.GetParameters()[1].ParameterType.GetGenericArguments()[0].GetGenericArguments().Length == 2)
			.MakeGenericMethod(sourceT, collT, resultT);
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression, Expr.Quote(collectionSel), Expr.Quote(resultSel)));
	}

	// One output column of a SQL-composed stage: logical name/type + the SQL STORAGE expression.
	readonly record struct SqlCol(string Name, Type LogicalType, Expr Storage);

	// Compiles a scalar expression to its SQL storage form. Single-path: the compose loop is the ONLY
	// execution route, so an expression that is not SQL-translatable — or that is a genuine user error
	// (unknown column/function, bad arg count/type) — throws UnsupportedKqlException, which propagates as the
	// precise error (there is no in-memory fallback to re-route it through). Always returns true or throws;
	// the bool/out shape is retained so the call sites read uniformly.
	static bool TryCompileStorage(Expression exprSyntax, ScalarContext ctx, out Expr storage)
	{
		storage = KqlScalar.Compile(exprSyntax, ctx);
		return true;
	}

	// Emits a storage-typed DynRow, projects (optionally DISTINCT) into it, and wraps the result as a
	// composable emitted SqlStage (schema/context/materializer derived from the columns).
	static SqlStage BuildEmittedStage(IQueryable source, Type inType, ParamExpr param, IReadOnlyList<SqlCol> cols, bool distinct, DateTime now)
	{
		var fields = cols.Select((c, i) => ($"C{i}", c.Storage.Type)).ToList();
		var rowType = EmitRowType(fields);
		var bindings = cols
			.Select((c, i) => (MemberBinding)Expr.Bind(rowType.GetProperty($"C{i}")!, c.Storage))
			.ToArray();
		var projector = Expr.Lambda(Expr.MemberInit(Expr.New(rowType), bindings), param);

		var q = DynSelect(source, inType, rowType, projector);
		if (distinct)
			q = DynDistinct(q, rowType);

		return MakeEmittedStage(q, rowType, cols.Select(c => (c.Name, c.LogicalType)).ToList(), now);
	}

	// Wraps an already-projected (element type = `rowType`, an emitted DynRow with props C0..Cn) IQueryable
	// as a composable SqlStage: builds the schema/context/materializer from the logical columns. `rowType`'s
	// C{i} property holds the STORAGE value; the i-th logical column maps it back at materialization.
	static SqlStage MakeEmittedStage(IQueryable query, Type rowType, IReadOnlyList<(string Name, Type Logical)> cols, DateTime now)
	{
		var schema = cols.Select((c, i) => new EmittedCol(c.Name, c.Logical, $"C{i}")).ToList();
		var props = cols.Select((c, i) => rowType.GetProperty($"C{i}")!).ToArray();
		var converters = cols.Select(c => StorageToLogical(c.Logical)).ToArray();
		var columns = cols.Select(c => new KqlColumn(c.Name, c.Logical)).ToList();

		object?[] ToRow(object o)
		{
			var arr = new object?[props.Length];
			for (var i = 0; i < props.Length; i++)
				arr[i] = converters[i](props[i].GetValue(o));
			return arr;
		}

		return new SqlStage
		{
			Query = query,
			ElementType = rowType,
			Columns = columns,
			MakeContext = p => new EmittedStorageScalarContext(p, schema) { UtcNow = now },
			ToLogicalRow = ToRow,
		};
	}

	// ---- summarize (WITH `by`): GROUP BY the resolved keys, project keys + aggregates. The DB groups
	// (no in-memory group table / dcount set exists any more), and the result composes further in SQL.
	// no-`by` summarize (a bare aggregate — also a composable stage, see SqlSummarizeNoBy) is refused here.
	// Any aggregate that cannot be translated (or a deferred case: string min/max collation) makes this return
	// null, and the summarize is REFUSED — it does not run anywhere else. ----
	static SqlStage? ComposeSummarize(SqlStage stage, SummarizeOperator op, DateTime now, KqlTranslationOptions options)
	{
		if (op.ByClause is null)
			return null;

		var x = Expr.Parameter(stage.ElementType, "x");
		var ctx = stage.MakeContext(x);
		var rowParam = Expr.Parameter(typeof(object?[]), "row");

		// by-keys → (name, logical type, storage expr over x)
		var keys = new List<SqlCol>();
		foreach (var element in op.ByClause.Expressions)
		{
			if (!TrySummarizeKey(element.Element, stage, ctx, x, rowParam, now, out var key))
				return null;
			keys.Add(key);
		}

		// Window pre-stage: two aggregate families need a ROW-level window over the group instead of a plain
		// SQL reduction — SQLite percentile (no native quantile: ROW_NUMBER of the nearest-rank row) and
		// arg_max/arg_min (a whole-ROW pick: ROW_NUMBER()=1 is the maximizing/minimizing row). ONE pre-stage
		// carries both (ApplyWindowStage) and the stage/keys/param/context are REBOUND over the windowed row,
		// so each aggregate becomes a conditional MAX over it. DuckDB percentile needs none of this (native
		// quantile_disc), but it DOES need the arg pick.
		Dictionary<string, PercentileSlot>? pctlSlots = null;
		Dictionary<string, ArgSlot>? argSlots = null;
		var pcts = options.Dialect is SqliteDialect ? CollectPercentileArgs(op, ctx, rowParam, stage, now) : [];
		var argCalls = CollectArgCalls(op, ctx, rowParam, stage, now);
		if (pcts.Count > 0 || argCalls.Count > 0)
			(stage, keys, pctlSlots, argSlots, x, ctx) = ApplyWindowStage(stage, keys, pcts, argCalls, x, ctx, now);

		// aggregates → (name, result logical type, builder producing the aggregate expr over the grouping).
		// arg_max/arg_min are handled ahead of the switch: ONE call yields SEVERAL output columns (the
		// maximized expression plus every returned expression), unlike every other aggregate.
		var aggs = new List<(string Name, Type Logical, Func<ParamExpr, Expr> Build)>();
		foreach (var element in op.Aggregates)
		{
			if (ArgCallNode(element.Element) is { } argCall)
			{
				aggs.AddRange(ArgAggs(argCall, x, argSlots));
				continue;
			}
			if (!TrySummarizeAgg(element.Element, ctx, x, rowParam, stage, now, options, pctlSlots, out var agg))
				return null;
			aggs.Add(agg);
		}

		// GROUP BY: source.GroupBy(x => new KeyType { K0 = key0(x), ... }). KeyType derives from DynRow so
		// EnumerableQuery groups by VALUE (matching SQL GROUP BY) — same reason distinct needs it.
		var keyType = EmitRowType(keys.Select((k, i) => ($"K{i}", k.Storage.Type)).ToList());
		var keyInit = Expr.MemberInit(Expr.New(keyType),
			keys.Select((k, i) => (MemberBinding)Expr.Bind(keyType.GetProperty($"K{i}")!, k.Storage)).ToArray());
		var grouped = DynGroupBy(stage.Query, stage.ElementType, keyType, Expr.Lambda(keyInit, x));

		// SELECT g => new ResultType { C0 = g.Key.K0, ..., <aggregates> }. Result cols = keys then aggregates.
		var groupingType = typeof(IGrouping<,>).MakeGenericType(keyType, stage.ElementType);
		var g = Expr.Parameter(groupingType, "g");
		var keyAccess = Expr.Property(g, "Key");

		var outCols = new List<(string Name, Type Logical, Expr Bind)>();
		for (var i = 0; i < keys.Count; i++)
			outCols.Add((keys[i].Name, keys[i].LogicalType, Expr.Property(keyAccess, $"K{i}")));
		foreach (var agg in aggs)
			outCols.Add((agg.Name, agg.Logical, agg.Build(g)));

		var resultType = EmitRowType(outCols.Select((c, i) => ($"C{i}", c.Bind.Type)).ToList());
		var resultInit = Expr.MemberInit(Expr.New(resultType),
			outCols.Select((c, i) => (MemberBinding)Expr.Bind(resultType.GetProperty($"C{i}")!, c.Bind)).ToArray());
		var projected = DynSelect(grouped, groupingType, resultType, Expr.Lambda(resultInit, g));

		return MakeEmittedStage(projected, resultType, outCols.Select(c => (c.Name, c.Logical)).ToList(), now);
	}

	// no-`by` summarize: a BARE aggregate whose result is exactly ONE ROW — so it is a COMPOSABLE step, not a
	// terminal, and every later operator (project/extend/where/order/take/another summarize) threads over that
	// row like over any other stage. TWO measured linq2db facts make the one-row guarantee real on SQLite AND
	// DuckDb:
	//  - a constant GroupBy whose key is NOT projected collapses to a BARE SQL aggregate (`SELECT COUNT(*) …`),
	//    which SQL defines as one row even over an EMPTY table — count/sum/avg/min/max/dcount already have it;
	//  - a CUSTOM aggregate (make_list/make_set, the approximate dcount) instead renders as a CORRELATED
	//    SUBQUERY over the whole table, which yields one IDENTICAL row per input row and ZERO rows over empty
	//    input. Hence the guards below: Take(1) collapses the duplicate rows, the Kusto empty-input default row
	//    (count→0, make_list/make_set→"[]", everything else→null) is UNIONed in behind an ordering column, and
	//    Take(1) again keeps the real row when both exist — exactly one row, always.
	// The default row has to be part of the QUERY, not appended to the materialized result: it must flow
	// THROUGH the later stages (`… | summarize count() | project count_` over an empty table is one row of 0,
	// and `| extend r = count_ * 2` is one row of 0 too). An aggregate that cannot be translated → null, and
	// the summarize is REFUSED.
	static SqlStage? SqlSummarizeNoBy(SqlStage stage, SummarizeOperator op, DateTime now, KqlTranslationOptions options)
	{
		var x = Expr.Parameter(stage.ElementType, "x");
		var ctx = stage.MakeContext(x);
		var rowParam = Expr.Parameter(typeof(object?[]), "row");

		// SQLite percentile / arg_max·arg_min in a no-`by` summarize: the same windowed pre-stage as
		// ComposeSummarize, with an EMPTY partition (ROW_NUMBER() OVER (ORDER BY …) / COUNT(x) OVER () span the
		// whole input). Empty input yields 0 windowed rows → 0 group rows → the default row below.
		Dictionary<string, PercentileSlot>? pctlSlots = null;
		Dictionary<string, ArgSlot>? argSlots = null;
		var pcts = options.Dialect is SqliteDialect ? CollectPercentileArgs(op, ctx, rowParam, stage, now) : [];
		var argCalls = CollectArgCalls(op, ctx, rowParam, stage, now);
		if (pcts.Count > 0 || argCalls.Count > 0)
			(stage, _, pctlSlots, argSlots, x, ctx) = ApplyWindowStage(stage, [], pcts, argCalls, x, ctx, now);

		// `Fn` is carried alongside so the empty-input default can tell make_list/make_set (the empty JSON array)
		// from every other ref-typed result (null).
		var aggs = new List<(string Name, Type Logical, Func<ParamExpr, Expr> Build, string? Fn)>();
		foreach (var element in op.Aggregates)
		{
			if (ArgCallNode(element.Element) is { } argCall)
				aggs.AddRange(ArgAggs(argCall, x, argSlots).Select(a => (a.Name, a.Logical, a.Build, (string?)argCall.Name.SimpleName)));
			else if (!TrySummarizeAgg(element.Element, ctx, x, rowParam, stage, now, options, pctlSlots, out var agg))
				return null;
			else
				aggs.Add((agg.Name, agg.Logical, agg.Build, AggFnName(element.Element)));
		}

		// GroupBy(x => 1) → a single constant group. Select the aggregates over it.
		// linq2db DEDUPLICATES identical select expressions (the same fact ApplyWindowStage's AddOrReuse handles),
		// so two aggregates compiling to ONE tree — `dcount(x)` vs `count_distinct(x)` — collapse to a single
		// emitted column. Mirror that here, or the positional column list below would name a column the SQL does
		// not emit: one emitted ordinal per DISTINCT expression, reused by every element that compiled to it.
		var grouped = DynGroupBy(stage.Query, stage.ElementType, typeof(int), Expr.Lambda(Expr.Constant(1), x));
		var groupingType = typeof(IGrouping<,>).MakeGenericType(typeof(int), stage.ElementType);
		var g = Expr.Parameter(groupingType, "g");
		var exprs = aggs.Select(a => a.Build(g)).ToList();
		var distinct = new List<(Expr Storage, string? Fn)>();
		var ords = new int[exprs.Count];
		var seen = new Dictionary<string, int>(StringComparer.Ordinal);
		for (var i = 0; i < exprs.Count; i++)
		{
			var key = exprs[i].ToString();
			if (!seen.TryGetValue(key, out var ord))
			{
				ord = distinct.Count;
				distinct.Add((exprs[i], aggs[i].Fn));
				seen[key] = ord;
			}
			ords[i] = ord;
		}
		var aggType = EmitRowType(distinct.Select((d, i) => ($"C{i}", d.Storage.Type)).ToList());
		var resultSel = Expr.Lambda(
			Expr.MemberInit(Expr.New(aggType),
				distinct.Select((d, i) => (MemberBinding)Expr.Bind(aggType.GetProperty($"C{i}")!, d.Storage)).ToArray()),
			g);
		var projected = DynTake(DynSelect(grouped, groupingType, aggType, resultSel), aggType, 1);

		// EXACTLY ONE ROW, by construction: Take(1) above collapses the correlated-subquery form's duplicate
		// rows; then the Kusto empty-input default row is UNIONed in behind it, ordered so the REAL row wins when
		// both exist, and capped to one. The aggregate row is re-rooted as an opaque SQL subquery FIRST
		// (ReRootAsSubquery) — needed both for the union (linq2db's set-operation builder throws while merging a
		// custom aggregate's projection) and for correctness downstream (a following operator must read the ROW,
		// not fold into the aggregate).
		var reRooted = ReRootAsSubquery(projected, aggType, distinct.Count);

		// Rank the real row ahead of the default row, then keep the first.
		var resultType = EmitRowType(
			distinct.Select((d, i) => ($"C{i}", d.Storage.Type)).Append((OrdProp, typeof(long))).ToList());
		var r = Expr.Parameter(aggType, "r");
		var rank = DynSelect(reRooted, aggType, resultType, Expr.Lambda(
			Expr.MemberInit(Expr.New(resultType),
				distinct.Select((d, i) => (MemberBinding)Expr.Bind(resultType.GetProperty($"C{i}")!, Expr.Property(r, $"C{i}")))
					.Append(Expr.Bind(resultType.GetProperty(OrdProp)!, Expr.Constant(0L))).ToArray()),
			r));
		var o = Expr.Parameter(resultType, "o");
		var oneRow = DynTake(
			DynOrderBy(
				DynConcat(rank, resultType, DefaultRow(resultType, distinct)),
				resultType, Expr.Lambda(Expr.Property(o, OrdProp), o), typeof(long), descending: false, isThen: false),
			resultType, 1);

		// Finally hand back ONE column per summarize element (a shared emitted column is read twice) so the stage's
		// logical schema maps positionally, and drop the ordering column.
		var outType = EmitRowType(aggs.Select((a, i) => ($"C{i}", distinct[ords[i]].Storage.Type)).ToList());
		var f = Expr.Parameter(resultType, "f");
		var final = DynSelect(oneRow, resultType, outType, Expr.Lambda(
			Expr.MemberInit(Expr.New(outType),
				aggs.Select((a, i) => (MemberBinding)Expr.Bind(outType.GetProperty($"C{i}")!, ColumnValue(f, i, ords, aggs))).ToArray()),
			f));

		return MakeEmittedStage(final, outType, aggs.Select(a => (a.Name, a.Logical)).ToList(), now);
	}

	// One summarize element's value off the one-row stage. make_list/make_set (and their _if forms) are pinned to
	// Kusto's EMPTY JSON array, never null: the aggregate builder wraps them in COALESCE, but that COALESCE does
	// not survive into the emitted SQL (measured — the SQLite statement carries none), and DuckDb's list aggregate
	// over zero rows is NULL, so the pin is repeated where the column is READ — the last word either backend gets.
	static Expr ColumnValue(ParamExpr row, int i, IReadOnlyList<int> ords, IReadOnlyList<(string Name, Type Logical, Func<ParamExpr, Expr> Build, string? Fn)> aggs)
	{
		Expr value = Expr.Property(row, $"C{ords[i]}");
		return aggs[i].Fn is "make_list" or "make_set" or "make_list_if" or "make_set_if"
			? Expr.Coalesce(value, Expr.Constant("[]"))
			: value;
	}

	// The name of the hidden discriminator column: 0 on the aggregate row, 1 on the empty-input default row.
	// NEVER part of the logical schema (MakeEmittedStage maps C0..Cn only).
	const string OrdProp = "Ord";

	// The Kusto empty-input default row, in the STORAGE domain of the emitted type: a non-nullable value-type
	// result (count/countif/dcount/count_distinct → long) defaults to its zero; a nullable/ref result
	// (sum/avg/min/max/arg_*) to null; make_list/make_set (and their _if forms) are the exception — their
	// ref-typed (string) result is a JSON array and Kusto yields the EMPTY array, the literal "[]".
	static object DefaultRow(Type rowType, IReadOnlyList<(Expr Storage, string? Fn)> distinct)
	{
		var row = Activator.CreateInstance(rowType)!;
		for (var i = 0; i < distinct.Count; i++)
		{
			var storage = distinct[i].Storage.Type;
			object? def = distinct[i].Fn is "make_list" or "make_set" or "make_list_if" or "make_set_if"
				? "[]"
				: storage.IsValueType && !KqlScalar.IsNullable(storage) ? Activator.CreateInstance(storage) : null;
			rowType.GetProperty($"C{i}")!.SetValue(row, def);
		}
		rowType.GetProperty(OrdProp)!.SetValue(row, 1L);
		return row;
	}

	static bool TrySummarizeKey(SyntaxNode element, SqlStage stage, ScalarContext ctx, ParamExpr x, ParamExpr rowParam, DateTime now, out SqlCol key)
	{
		key = default;
		switch (element)
		{
			case NameReference n:
				{
					var idx = ResolveColumnIndexCI(stage.Columns, n.SimpleName);
					if (idx >= 0)
					{
						if (!TryCompileStorage(n, ctx, out var e))
							return false;
						key = new SqlCol(stage.Columns[idx].Name, stage.Columns[idx].ClrType, e);
						return true;
					}
					key = new SqlCol(n.SimpleName, typeof(string), ctx.ResolveProperties(n.SimpleName));
					return true;
				}
			case PathExpression p when IsPropertiesPath(p, out var propKey):
				key = new SqlCol("Properties." + propKey, typeof(string), ctx.ResolveProperties(propKey));
				return true;
			case ElementExpression el when IsPropertiesIndex(el, out var idxKey):
				key = new SqlCol("Properties." + idxKey, typeof(string), ctx.ResolveProperties(idxKey));
				return true;
			case SimpleNamedExpression { Name: NameDeclaration alias, Expression: var expr }:
				return TryKeyExpr(expr, alias.Name.SimpleName, stage, ctx, x, rowParam, now, out key);
			case FunctionCallExpression f:
				return TryKeyExpr(f, DefaultKeyName(f), stage, ctx, x, rowParam, now, out key);
			default:
				throw new UnsupportedKqlException(
					$"summarize by '{element.Kind}' not supported (column ref, Properties.<key>, Properties[\"key\"], or 'name = expression')");
		}
	}

	static bool TryKeyExpr(Expression expr, string name, SqlStage stage, ScalarContext ctx, ParamExpr x, ParamExpr rowParam, DateTime now, out SqlCol key)
	{
		key = default;
		if (!TryCompileStorage(expr, ctx, out var storage))
			return false;
		var logicalType = KqlScalar.Compile(expr, new RowScalarContext(rowParam, stage.Columns) { UtcNow = now }).Type;
		key = new SqlCol(name, logicalType, storage);
		return true;
	}

	// The aggregate function's simple name (unwrapping an `alias = fn(...)`), or null for a non-call element.
	// Used by SqlSummarizeNoBy to pick the empty-input default (make_list/make_set → "[]").
	static string? AggFnName(SyntaxNode element) => element switch
	{
		FunctionCallExpression f => f.Name.SimpleName,
		SimpleNamedExpression { Expression: FunctionCallExpression f } => f.Name.SimpleName,
		_ => null,
	};

	// The aggregate functions the summarize compiler implements — the ONE data home for "which aggregates
	// work". The switch in TrySummarizeAgg is the implementation (plus the arg_max/arg_min arm AHEAD of it —
	// those return several columns from one call, and CollectArgCalls stages their row pick); its default arm
	// quotes THIS list, and KqlCompletionService reaches it through KqlScalar.CanCompileAggregate, so the
	// completer cannot offer an aggregate the compiler rejects (and vice versa is pinned by
	// KqlOperatorCapabilityTests). Deliberately absent: `percentiles` (it throws a bespoke "use one
	// percentile(expr, P) per value" message), the rest of the Kusto catalogue — bag/series/window/
	// stdev/variance/take_any/hll/tdigest forms — and the `*if` siblings this card left alone (`sumif`,
	// `make_list_with_nulls` — the latter needs a filter-less JSON-array template).
	public static readonly IReadOnlyList<string> SupportedAggregates =
	[
		"arg_max", "arg_min", "avg", "avgif", "count", "count_distinct", "count_distinctif", "countif",
		"dcount", "dcountif", "make_list", "make_list_if", "make_set", "make_set_if", "max", "maxif",
		"min", "minif", "percentile", "sum",
	];

	static bool TrySummarizeAgg(SyntaxNode element, ScalarContext ctx, ParamExpr x, ParamExpr rowParam, SqlStage stage, DateTime now,
		KqlTranslationOptions options, IReadOnlyDictionary<string, PercentileSlot>? pctlSlots,
		out (string Name, Type Logical, Func<ParamExpr, Expr> Build) agg)
	{
		agg = default;
		var (name, call) = element switch
		{
			FunctionCallExpression f => ($"{f.Name.SimpleName}_", f),
			SimpleNamedExpression { Name: NameDeclaration alias, Expression: FunctionCallExpression f } => (alias.Name.SimpleName, f),
			_ => throw new UnsupportedKqlException($"summarize aggregate '{element.Kind}' not supported"),
		};
		var fn = call.Name.SimpleName;

		// A SCALAR OVER AN AGGREGATE (`round(avg(Level), 1)`, `tostring(count())`, `round(percentile(x, 99), 0)`):
		// the aggregate is NOT the root of the element, so the switch below would report the WRAPPING function as
		// an unknown aggregate ("aggregate 'round' not supported (supported: …)" — a confusing message, because
		// round IS a supported scalar). Resolve it the other way round: compile the aggregate(s) inside the tree
		// to their group-level SQL expressions and the wrapping scalar OVER them — which is exactly the SQL the
		// query needs (`ROUND(AVG(Level), 1)`), with no per-function aggregate twin. An element that names no
		// aggregate at all falls through to the switch and keeps its supported-list error.
		if (!IsSupportedAggregate(fn) && ContainsAggregate(call))
			return TryScalarOverAggregate(call, name, ctx, x, rowParam, stage, now, options, pctlSlots, out agg);

		var args = call.ArgumentList.Expressions;
		var source = x.Type;

		bool Arg(string forFn, out Expr arg)
		{
			arg = null!;
			if (args.Count != 1)
				throw new UnsupportedKqlException($"{forFn}() takes exactly 1 argument, got {args.Count}");
			return TryCompileStorage(args[0].Element, ctx, out arg);
		}

		static void RequireNumeric(Type t, string forFn)
		{
			if (!KqlScalar.IsNumericType(KqlScalar.NonNullable(t)))
				throw new UnsupportedKqlException($"{forFn}() requires a numeric argument, got {t.Name}");
		}

		// The `*if` family's predicate: exactly (expression, predicate), the predicate boolean. Returns the
		// predicate's SQL storage form; the caller wraps its selector in CASE WHEN <pred> (a filtered-out row
		// contributes NULL, which every aggregate here already treats as "no value").
		Expr Predicate(string forFn)
		{
			if (args.Count != 2)
				throw new UnsupportedKqlException($"{forFn}() takes exactly 2 arguments (expr, predicate), got {args.Count}");
			var p = Storage(args[1].Element, ctx);
			if (p.Type != typeof(bool))
				throw new UnsupportedKqlException($"{forFn}() requires a boolean predicate as its second argument, got {p.Type.Name}");
			return p;
		}

		// min/max and their *if forms share the whole shape: orderable-type validation, a null-capable storage
		// selector, and Enumerable Min/Max over the group. A non-null `pred` wraps the selector in
		// CASE WHEN pred THEN arg END — the *if restriction, so an all-false group reduces to MIN/MAX(NULL) =
		// null (Kusto: null, never the aggregate's own zero/minimum).
		(string Name, Type Logical, Func<ParamExpr, Expr> Build) MinMaxBy(string mm, string forFn, Expression argSyntax, Expr? pred)
		{
			var arg = Storage(argSyntax, ctx);
			var argLogical = LogicalTypeOf(argSyntax, rowParam, stage, now);
			var nnLogical = KqlScalar.NonNullable(argLogical);
			// min/max composes in SQL for every orderable storage type: numeric / datetime (epoch-ms) /
			// timespan (ticks) order natively; STRING via the plain (NO IComparer) g.Min()/g.Max() selector
			// overload → SQLite MIN/MAX = BINARY collation = codepoint order (the PORTABLE engine promise —
			// KustoLoco doesn't implement string min/max, so .NET-ordinal was never a promise); BOOL is
			// stored 0/1 so MIN/MAX order natively too (logical result bool). No type falls back — every
			// min/max is SQL. A genuinely non-orderable arg (e.g. dynamic) would throw at Compile, which
			// propagates as the precise user error.
			if (nnLogical != typeof(string) && nnLogical != typeof(bool)
				&& !KqlScalar.IsNumericType(nnLogical) && nnLogical != typeof(DateTime) && nnLogical != typeof(TimeSpan))
				throw new UnsupportedKqlException($"{forFn}() does not support {nnLogical.Name}");
			var storageResT = Nullable(arg.Type);
			var value = Expr.Convert(arg, storageResT);
			var sel = Expr.Lambda(pred is null ? value : Expr.Condition(pred, value, Expr.Constant(null, storageResT)), x);
			return (name, Nullable(argLogical), g => Expr.Call(MinMaxSelM(mm, source, storageResT), g, sel));
		}

		// COUNT(DISTINCT <arg, restricted to the rows where pred holds>) — the exact distinct count behind
		// dcount (Exact mode, and every SQLite Approx degrade), dcountif, count_distinct and count_distinctif.
		// Kusto's count_distinct is exact by definition, so it never takes the approximate arm. A null argument
		// is not a value (COUNT(DISTINCT) skips NULL natively; the explicit IS NOT NULL filter is the one the
		// bare dcount arm already carried). An all-false group counts 0 — Kusto's count_distinctif returns 0,
		// not null, because the count itself is well defined over no rows. NOTE that Kusto's own dcountif(match)
		// documentation tips that it "might return an error" when no rows pass the predicate: we deliberately
		// DEVIATE and pin 0 there, because the engine's rule for an unsupported/divergent option is to DEGRADE
		// to the reference behaviour, never to error (spec/kql-semantic-options).
		(string Name, Type Logical, Func<ParamExpr, Expr> Build) ExactDistinct(Expression argSyntax, Expr? pred)
		{
			var arg = Storage(argSyntax, ctx);
			var nsArg = Nullable(arg.Type);
			var selected = pred is null
				? arg
				: Expr.Condition(pred, Expr.Convert(arg, nsArg), Expr.Constant(null, nsArg));
			var selT = selected.Type;
			var sel = Expr.Lambda(selected, x);
			return (name, typeof(long), g =>
			{
				Expr q = Expr.Call(SelectM(source, selT), g, sel);
				if (!selT.IsValueType || KqlScalar.IsNullable(selT))
				{
					var v = Expr.Parameter(selT, "v");
					q = Expr.Call(WhereM(selT), q, Expr.Lambda(Expr.NotEqual(v, Expr.Constant(null, selT)), v));
				}
				return Expr.Convert(Expr.Call(EnumM("Count", 1, selT), Expr.Call(EnumM("Distinct", 1, selT), q)), typeof(long));
			}
			);
		}

		switch (fn)
		{
			case "count":
				if (args.Count != 0)
					throw new UnsupportedKqlException($"count() takes no arguments, got {args.Count}");
				agg = (name, typeof(long), g => Expr.Convert(Expr.Call(EnumM("Count", 1, source), g), typeof(long)));
				return true;

			case "countif":
				{
					if (!Arg("countif", out var pred))
						return false;
					if (pred.Type != typeof(bool))
						throw new UnsupportedKqlException($"countif() requires a boolean predicate, got {pred.Type.Name}");
					// SUM(CASE WHEN pred THEN 1 ELSE 0 END) — the safe form (never null; every group non-empty).
					var sel = Expr.Lambda(Expr.Condition(pred, Expr.Constant(1L), Expr.Constant(0L)), x);
					agg = (name, typeof(long), g => Expr.Call(SumM(source, typeof(long)), g, sel));
					return true;
				}

			case "sum":
				{
					if (!Arg("sum", out var arg))
						return false;
					RequireNumeric(arg.Type, "sum");
					var resT = KqlScalar.NonNullable(arg.Type) == typeof(double) ? typeof(double?) : typeof(long?);
					var sel = Expr.Lambda(Expr.Convert(arg, resT), x);
					agg = (name, resT, g => Expr.Call(SumM(source, resT), g, sel));
					return true;
				}

			case "avg":
				{
					if (!Arg("avg", out var arg))
						return false;
					RequireNumeric(arg.Type, "avg");
					var sel = Expr.Lambda(Expr.Convert(arg, typeof(double?)), x);
					agg = (name, typeof(double?), g => Expr.Call(AvgM(source, typeof(double?)), g, sel));
					return true;
				}

			case "avgif":
				{
					var pred = Predicate("avgif");
					var arg = Storage(args[0].Element, ctx);
					RequireNumeric(arg.Type, "avgif");
					// AVG(CASE WHEN pred THEN arg END): SQL AVG skips the NULLs the predicate produced, so an
					// all-false group averages nothing → NULL (Kusto, never 0).
					var sel = Expr.Lambda(
						Expr.Condition(pred, Expr.Convert(arg, typeof(double?)), Expr.Constant(null, typeof(double?))), x);
					agg = (name, typeof(double?), g => Expr.Call(AvgM(source, typeof(double?)), g, sel));
					return true;
				}

			case "min":
			case "max":
				{
					if (args.Count != 1)
						throw new UnsupportedKqlException($"{fn}() takes exactly 1 argument, got {args.Count}");
					agg = MinMaxBy(fn == "min" ? "Min" : "Max", fn, args[0].Element, null);
					return true;
				}

			case "minif":
			case "maxif":
				{
					var pred = Predicate(fn);
					agg = MinMaxBy(fn == "minif" ? "Min" : "Max", fn, args[0].Element, pred);
					return true;
				}

			case "dcount":
				{
					if (!Arg("dcount", out var arg))
						return false;
					var argT = arg.Type;
					// Approx mode on DuckDB → native approx_count_distinct (HyperLogLog; skips NULLs like exact
					// COUNT(DISTINCT)). Anything else — Exact mode, OR Approx on a backend without an approximate
					// primitive (SQLite) — DEGRADES to the existing exact COUNT(DISTINCT) (spec kql-semantic-options:
					// degrade, not error). Result type stays `long` either way.
					if (options.DCountMode == KqlDCountMode.Approx && options.Dialect is DuckDbDialect)
					{
						var approxSel = Expr.Lambda(arg, x);
						agg = (name, typeof(long), g =>
						{
							Expr selected = Expr.Call(SelectM(source, argT), g, approxSel);
							return Expr.Call(AggExtM(nameof(KqlAggregateExpressions.ApproxCountDistinct), argT), selected);
						}
						);
						return true;
					}
					agg = ExactDistinct(args[0].Element, null);
					return true;
				}

			case "dcountif":
				{
					var pred = Predicate("dcountif");
					// Same Approx degrade rule as dcount: the DCountMode knob belongs to the dcount FAMILY, so
					// dcountif follows it rather than quietly staying exact under an explicit Approx request.
					if (options.DCountMode == KqlDCountMode.Approx && options.Dialect is DuckDbDialect)
					{
						var arg = Storage(args[0].Element, ctx);
						var nsT = Nullable(arg.Type);
						var approxSel = Expr.Lambda(
							Expr.Condition(pred, Expr.Convert(arg, nsT), Expr.Constant(null, nsT)), x);
						agg = (name, typeof(long), g =>
							Expr.Call(AggExtM(nameof(KqlAggregateExpressions.ApproxCountDistinct), nsT),
								Expr.Call(SelectM(source, nsT), g, approxSel)));
						return true;
					}
					agg = ExactDistinct(args[0].Element, pred);
					return true;
				}

			case "count_distinct":
				{
					if (args.Count != 1)
						throw new UnsupportedKqlException($"count_distinct() takes exactly 1 argument, got {args.Count}");
					// Kusto's count_distinct IS the exact distinct count — the same COUNT(DISTINCT) as dcount's
					// exact path, so it never takes the approximate arm.
					agg = ExactDistinct(args[0].Element, null);
					return true;
				}

			case "count_distinctif":
				{
					var pred = Predicate("count_distinctif");
					agg = ExactDistinct(args[0].Element, pred);
					return true;
				}

			case "make_list":
			case "make_set":
				{
					if (!Arg(fn, out var arg))
						return false;
					// Restrict by LOGICAL type (NOT the storage .Type — a datetime's storage is epoch-ms `long`,
					// which we must NOT admit): only string/int/long/double aggregate identically across backends
					// (integers render as integer text, doubles as canonical JSON numbers, on both). bool (0/1 vs
					// true/false) and datetime/timespan (epoch-ms/ticks number) diverge → reject (v1).
					var argLogical = KqlScalar.NonNullable(
						KqlScalar.Compile(args[0].Element, new RowScalarContext(rowParam, stage.Columns) { UtcNow = now }).Type);
					if (argLogical != typeof(string) && argLogical != typeof(int) && argLogical != typeof(long) && argLogical != typeof(double))
						throw new UnsupportedKqlException(
							$"{fn}() supports only string, int, long, or double arguments (got {argLogical.Name})");
					var argT = arg.Type;
					var sel = Expr.Lambda(arg, x);
					var method = fn == "make_list"
						? nameof(KqlAggregateExpressions.MakeList)
						: nameof(KqlAggregateExpressions.MakeSet);
					// Result is JSON-array TEXT (typeof(string)); null-skip + value-ascending order + set-dedup all
					// live in the per-dialect [Sql.Extension] template. Empty no-`by` input → "[]" (SqlSummarizeNoBy),
					// a group with NO surviving value → COALESCE'd to "[]" (DuckDB's to_json(list(…)) yields NULL for
					// an empty list, SQLite's json_group_array already yields '[]' — Kusto's empty array wins).
					agg = (name, typeof(string), g =>
						Expr.Coalesce(
							Expr.Call(AggExtM(method, argT), Expr.Call(SelectM(source, argT), g, sel)),
							Expr.Constant("[]")));
					return true;
				}

			case "make_list_if":
			case "make_set_if":
				{
					var pred = Predicate(fn);
					var arg = Storage(args[0].Element, ctx);
					// Same JSON-identical LOGICAL-type restriction as make_list/make_set (see that arm).
					var argLogical = KqlScalar.NonNullable(LogicalTypeOf(args[0].Element, rowParam, stage, now));
					if (argLogical != typeof(string) && argLogical != typeof(int) && argLogical != typeof(long) && argLogical != typeof(double))
						throw new UnsupportedKqlException(
							$"{fn}() supports only string, int, long, or double arguments (got {argLogical.Name})");
					// The predicate rides the ELEMENT expression: a filtered-out row contributes NULL, and the
					// per-dialect template's FILTER (… IS NOT NULL) drops it — so the array holds exactly the
					// predicate's rows, with make_list/make_set's order and set-dedup unchanged. An all-false
					// group (and an empty no-`by` input) yields the empty array "[]", as Kusto does.
					var nsT = Nullable(arg.Type);
					var sel = Expr.Lambda(Expr.Condition(pred, Expr.Convert(arg, nsT), Expr.Constant(null, nsT)), x);
					var method = fn == "make_list_if"
						? nameof(KqlAggregateExpressions.MakeList)
						: nameof(KqlAggregateExpressions.MakeSet);
					agg = (name, typeof(string), g =>
						Expr.Coalesce(
							Expr.Call(AggExtM(method, nsT), Expr.Call(SelectM(source, nsT), g, sel)),
							Expr.Constant("[]")));
					return true;
				}

			case "percentile":
				{
					// percentile(expr, P) — EXACT NEAREST-RANK (spec kql-percentile; owner decision — NOT
					// KustoLoco's type-5 interpolation): over a group's non-null values sorted ascending
					// v[1..n], rank r = MAX(1, ceil(n·P/100)), result = v[r]. P=0 → min, P=100 → max; nulls
					// ignored; empty/all-null group → null. The result is an ACTUAL stored value, so datetime/
					// timespan work — the picked epoch-ms/ticks value round-trips through StorageToLogical.
					if (args.Count != 2)
						throw new UnsupportedKqlException($"percentile() takes exactly 2 arguments (expr, percentile), got {args.Count}");
					var p = PercentileLiteral(args[1].Element);
					var argLogical = KqlScalar.Compile(args[0].Element, new RowScalarContext(rowParam, stage.Columns) { UtcNow = now }).Type;
					var nnLogical = KqlScalar.NonNullable(argLogical);
					if (!KqlScalar.IsNumericType(nnLogical) && nnLogical != typeof(DateTime) && nnLogical != typeof(TimeSpan))
						throw new UnsupportedKqlException(
							$"percentile() supports numeric, datetime, or timespan arguments (got {nnLogical.Name})");

					// SQLite: the summarize was rebound over the windowed pre-stage (ApplyPercentileWindowStage);
					// the aggregate is a conditional MAX picking the value at the nearest-rank row:
					// MAX(CASE WHEN __rn = MAX(1, ceil(cnt·P/100)) THEN arg END). Exactly one row per group
					// matches (ROW_NUMBER is unique in the partition); an all-null group matches rn=1 whose
					// value is NULL (nulls sort last, and all values are null) → MAX(NULL) = null.
					if (pctlSlots is not null)
					{
						var slot = pctlSlots[PercentileArgKey(args[0].Element)];
						var nsT = Nullable(slot.StorageType);
						var rn = Expr.Property(x, slot.RnProp);
						var cnt = Expr.Property(x, slot.CntProp);
						var sel = Expr.Lambda(
							Expr.Condition(Expr.Equal(rn, NearestRankExpr(cnt, p)),
								Expr.Convert(Expr.Property(x, slot.ArgProp), nsT),
								Expr.Constant(null, nsT)),
							x);
						agg = (name, Nullable(argLogical), g => Expr.Call(MinMaxSelM("Max", source, nsT), g, sel));
						return true;
					}

					// DuckDB: native quantile_disc(x, P/100) — verified equal to the nearest-rank formula on every
					// group (nulls ignored; empty/all-null → NULL). Composed like the other custom aggregates:
					// g.Select(x => arg).QuantileDisc(p). The fraction is a DECIMAL, never a double: DuckDB's
					// discrete rank is arch-dependent when it rides on a double (v=[1..10], p=0.9 → 9 on win-x64
					// but 10 on linux-arm64), while the decimal form is rank-exact on both — see QuantileDisc.
					if (!TryCompileStorage(args[0].Element, ctx, out var argStorage))
						return false;
					var qT = Nullable(argStorage.Type);
					var qSel = Expr.Lambda(Expr.Convert(argStorage, qT), x);
					agg = (name, Nullable(argLogical), g =>
					{
						Expr selected = Expr.Call(SelectM(source, qT), g, qSel);
						return Expr.Call(AggExtM(nameof(KqlAggregateExpressions.QuantileDisc), qT), selected, Expr.Constant((decimal)p / 100m));
					}
					);
					return true;
				}

			case "percentiles":
				throw new UnsupportedKqlException(
					"percentiles() (multi-value) is not supported; use one percentile(expr, P) per value");

			default:
				throw new UnsupportedKqlException(
					$"aggregate '{fn}' not supported (supported: {string.Join(", ", SupportedAggregates)})");
		}
	}

	// Is this function name one of the aggregates the switch above implements? The set itself has ONE home —
	// SupportedAggregates (whose default arm quotes it, and which KqlScalar.CanCompileAggregate reads).
	static bool IsSupportedAggregate(string fn) => SupportedAggregates.Contains(fn, StringComparer.Ordinal);

	// Every function call in a summarize ELEMENT: the element's own root call (through an `alias = …`) plus every
	// call nested inside its scalar tree. A nested call is a first-class aggregate for the window pre-stagers —
	// `round(percentile(x, 99), 0)` must be staged exactly like a root `percentile(x, 99)`, or the percentile
	// would look unstaged and take the DuckDb-native arm on SQLite.
	static IEnumerable<FunctionCallExpression> FunctionCalls(SyntaxNode element)
	{
		var root = AggCallNode(element);
		if (root is not null)
			yield return root;
		foreach (var call in element.GetDescendants<FunctionCallExpression>())
			if (!ReferenceEquals(call, root))
				yield return call;
	}

	// Whether a summarize ELEMENT carries an aggregate anywhere inside its scalar tree (`round(avg(x), 1)`).
	static bool ContainsAggregate(SyntaxNode element) =>
		FunctionCalls(element).Any(c => IsSupportedAggregate(c.Name.SimpleName));

	// A SCALAR OVER AN AGGREGATE, compiled to one group-level expression builder. The recursion walks ONLY the
	// spine from the scalar root down to each aggregate: at an aggregate call it substitutes that aggregate's own
	// SQL expression, at a scalar function call it applies the SAME KqlScalarFunctions delegate the ordinary scalar
	// compiler uses, and an aggregate-FREE subtree goes straight through KqlScalar.Compile — so no scalar semantics
	// are duplicated here and `round(avg(Level), 1)` needs no `roundavg` twin.
	//
	// The LOGICAL (output-column) type is derived by the same recursion run in the semantic row domain: each
	// aggregate stands in as a NON-NULLABLE parameter of its logical type and the delegates are the context-aware
	// ones, which is the same authority LogicalTypeOf uses for any computed column. (Nullability at VALUE time —
	// an empty group — is carried by the SQL expression, not by this type; and a scalar that demands a
	// non-nullable STORAGE operand, e.g. startofday over an aggregate, is still refused by the storage scalar
	// compiler exactly as it is for any other nullable computed column — pre-existing, unchanged here.)
	static bool TryScalarOverAggregate(FunctionCallExpression call, string name, ScalarContext ctx, ParamExpr x,
		ParamExpr rowParam, SqlStage stage, DateTime now, KqlTranslationOptions options,
		IReadOnlyDictionary<string, PercentileSlot>? pctlSlots,
		out (string Name, Type Logical, Func<ParamExpr, Expr> Build) agg)
	{
		agg = default;
		var logicalCtx = new RowScalarContext(rowParam, stage.Columns) { UtcNow = now };

		// null = an aggregate inside is not SQL-translatable → the summarize is REFUSED (same contract as the
		// ordinary aggregate path).
		Func<ParamExpr, Expr>? BuildNode(Expression node, bool logical)
		{
			if (node is FunctionCallExpression c && IsSupportedAggregate(c.Name.SimpleName))
			{
				if (c.Name.SimpleName is "arg_max" or "arg_min")
					throw new UnsupportedKqlException(
						$"{c.Name.SimpleName}() cannot be wrapped in a scalar expression: it returns one column per argument");
				if (!TrySummarizeAgg(c, ctx, x, rowParam, stage, now, options, pctlSlots, out var inner))
					return null;
				// The stand-in is NON-NULLABLE: it types the scalar over the aggregate's COLUMN type. Whether the
				// aggregate is null at value time (an empty group) is carried by the SQL expression itself, and a
				// context-aware scalar (startofday/todatetime/…) expects the non-nullable logical shape here.
				return logical ? _ => Expr.Parameter(KqlScalar.NonNullable(inner.Logical), "agg") : inner.Build;
			}
			if (node is ParenthesizedExpression paren)
				return BuildNode(paren.Expression, logical);
			if (!ContainsAggregate(node))
			{
				var e = KqlScalar.Compile(node, logical ? logicalCtx : ctx);
				return _ => e;
			}
			if (node is not FunctionCallExpression scalar)
				throw new UnsupportedKqlException(
					$"aggregate inside '{node.Kind}' is not supported; an aggregate in a summarize element may only be the "
					+ "element itself or an argument of a scalar function (e.g. round(avg(Level), 1))");
			if (!KqlScalarFunctions.TryResolve(scalar.Name.SimpleName, out var fn))
				throw new UnsupportedKqlException($"function '{scalar.Name.SimpleName}' not supported");
			var builders = new List<Func<ParamExpr, Expr>>();
			foreach (var a in scalar.ArgumentList.Expressions)
			{
				if (BuildNode(a.Element, logical) is not { } b)
					return null;
				builders.Add(b);
			}
			var sctx = logical ? logicalCtx : ctx;
			return g => fn(builders.Select(b => b(g)).ToList(), sctx);
		}

		var build = BuildNode(call, logical: false);
		var logicalBuild = BuildNode(call, logical: true);
		if (build is null || logicalBuild is null)
			return false;
		// The grouping parameter is irrelevant in the logical pass; a fresh one just types the tree.
		var probe = Expr.Parameter(typeof(IGrouping<,>).MakeGenericType(typeof(int), x.Type), "g");
		agg = (name, logicalBuild(probe).Type, build);
		return true;
	}

	// One SQLite percentile window slot: the pre-stage row properties carrying the percentile ARG value and
	// its per-partition ROW_NUMBER (nulls-last, value-ascending) and non-null COUNT — shared by every
	// percentile over the same argument expression.
	sealed record PercentileSlot(string ArgProp, string RnProp, string CntProp, Type StorageType);

	// One arg_max/arg_min window slot: the pre-stage ROW_NUMBER column (1 = the winning ROW of the group) plus
	// the output columns picked off it — [0] is the maximized/minimized expression itself, [1..] the returned
	// ones, in Kusto's output order.
	sealed record ArgPick(string Name, string Prop, Type Logical);
	sealed record ArgSlot(string RnProp, IReadOnlyList<ArgPick> Picks);

	// One arg_max/arg_min call as the window pre-stage needs it: the order-key storage expression (Max → a
	// ROW_NUMBER ordered DESC, min → ASC) with its output name/logical type, and every returned expression.
	sealed record ArgCall(string Key, bool Max, string MaxName, Type MaxLogical, Expr Maximized,
		IReadOnlyList<(string Name, Expr Storage, Type Logical)> Returns);

	// The aggregate node of a summarize element, or null when it is not a function call at all.
	static FunctionCallExpression? AggCallNode(SyntaxNode element) => element switch
	{
		FunctionCallExpression f => f,
		SimpleNamedExpression { Expression: FunctionCallExpression f } => f,
		_ => null,
	};

	// The arg_max/arg_min call of a summarize element, or null for any other aggregate.
	static FunctionCallExpression? ArgCallNode(SyntaxNode element) =>
		AggCallNode(element) is { } f && f.Name.SimpleName is "arg_max" or "arg_min" ? f : null;

	// The dictionary key of an arg_max/arg_min call — its own source text, so the pre-stage collector and the
	// aggregate builder (which only sees the parsed call) agree on one slot per call.
	static string ArgCallKey(FunctionCallExpression call) => call.ToString().Trim();

	// The LOGICAL (KQL-visible) type of an expression — what an output column declares.
	static Type LogicalTypeOf(Expression e, ParamExpr rowParam, SqlStage stage, DateTime now) =>
		KqlScalar.Compile(e, new RowScalarContext(rowParam, stage.Columns) { UtcNow = now }).Type;

	// Compiles a scalar expression to its SQL storage form, for call sites already on the throw path (no
	// fallback to route): TryCompileStorage always returns true or throws.
	static Expr Storage(Expression exprSyntax, ScalarContext ctx)
	{
		TryCompileStorage(exprSyntax, ctx, out var storage);
		return storage;
	}

	// The output column name of an arg_max/arg_min expression argument: Kusto keeps the INPUT name for a bare
	// column reference (`arg_max(ts, Message)` yields columns `ts` and `Message`), the `Properties.<key>`
	// logical name for a bag access, and the argument's own source text otherwise.
	static string ArgColName(Expression e) => e switch
	{
		NameReference n => n.SimpleName,
		PathExpression p when IsPropertiesPath(p, out var k) => "Properties." + k,
		ElementExpression el when IsPropertiesIndex(el, out var k) => "Properties." + k,
		_ => e.ToString().Trim(),
	};

	// Collects every arg_max/arg_min of a summarize as its pre-stage order key + returned columns. Validates
	// arity/aliases and compiles the expressions HERE, so a bad arg_max errors eagerly even before the window
	// stage is built. Empty when the summarize has no arg pick.
	static List<ArgCall> CollectArgCalls(SummarizeOperator op, ScalarContext ctx, ParamExpr rowParam, SqlStage stage, DateTime now)
	{
		var result = new List<ArgCall>();
		foreach (var element in op.Aggregates)
		{
			if (ArgCallNode(element.Element) is not { } call)
				continue;
			var fn = call.Name.SimpleName;
			// arg_max/arg_min return one column per argument (the maximized expression FIRST, then each returned
			// one), so a single alias has nothing to name — reject it instead of silently dropping the name.
			if (element.Element is SimpleNamedExpression { Name: NameDeclaration alias })
				throw new UnsupportedKqlException(
					$"'{alias.Name.SimpleName} = {fn}(...)' cannot be aliased: {fn}() returns one column per argument " +
					"(the maximized expression plus each returned expression), so name them by using one call per value");
			var args = call.ArgumentList.Expressions;
			if (args.Count < 2)
				throw new UnsupportedKqlException(
					$"{fn}() takes a maximized expression and at least one returned expression, got {args.Count} argument(s)");
			foreach (var a in args)
				if (a.Element is StarExpression)
					throw new UnsupportedKqlException(
						$"{fn}(..., *) is not supported; name the returned expressions explicitly");
			var rets = new List<(string Name, Expr Storage, Type Logical)>();
			for (var i = 1; i < args.Count; i++)
				rets.Add((ArgColName(args[i].Element), Storage(args[i].Element, ctx),
					LogicalTypeOf(args[i].Element, rowParam, stage, now)));
			result.Add(new ArgCall(
				ArgCallKey(call),
				fn == "arg_max",
				ArgColName(args[0].Element),
				LogicalTypeOf(args[0].Element, rowParam, stage, now),
				Storage(args[0].Element, ctx),
				rets));
		}
		return result;
	}

	// The output columns of an arg_max/arg_min aggregate, rebound over the windowed pre-stage: one column per
	// argument (the maximized expression first, then each returned expression — Kusto's order and names),
	// each read off the group's WINNING row via MAX(CASE WHEN <rn> = 1 THEN <col> END). Exactly one row per
	// group carries rn=1, so the MAX is a pick, not a reduction. Every column is nullable: the winning row's
	// value may itself be null, and an EMPTY input has no row at all (Kusto: null per column).
	static List<(string Name, Type Logical, Func<ParamExpr, Expr> Build)> ArgAggs(FunctionCallExpression call,
		ParamExpr x, IReadOnlyDictionary<string, ArgSlot>? argSlots)
	{
		var fn = call.Name.SimpleName;
		if (argSlots is null || !argSlots.TryGetValue(ArgCallKey(call), out var slot))
			throw new UnsupportedKqlException(
				$"{fn}() was not staged for its windowed row pick (internal: CollectArgCalls skipped it)");
		var source = x.Type;
		var rn = Expr.Property(x, slot.RnProp);
		var result = new List<(string Name, Type Logical, Func<ParamExpr, Expr> Build)>();
		foreach (var pick in slot.Picks)
		{
			var prop = Expr.Property(x, pick.Prop);
			var nsT = Nullable(prop.Type);
			var sel = Expr.Lambda(
				Expr.Condition(Expr.Equal(rn, Expr.Constant(1L)), Expr.Convert(prop, nsT), Expr.Constant(null, nsT)), x);
			result.Add((pick.Name, Nullable(pick.Logical), g => Expr.Call(MinMaxSelM("Max", source, nsT), g, sel)));
		}
		return result;
	}

	// The constant percentile literal P of percentile(expr, P): a numeric literal in [0,100] (anything else —
	// a column ref, a computed expression, out-of-range — is an eager UnsupportedKqlException).
	static double PercentileLiteral(Expression e)
	{
		var v = e switch
		{
			LiteralExpression { LiteralValue: long l } => (double)l,
			LiteralExpression { LiteralValue: int i } => i,
			LiteralExpression { LiteralValue: double d } => d,
			LiteralExpression { LiteralValue: decimal m } => (double)m,
			_ => throw new UnsupportedKqlException("percentile() requires a constant numeric literal percentile in [0,100]"),
		};
		if (double.IsNaN(v) || v < 0 || v > 100)
			throw new UnsupportedKqlException($"percentile() percentile must be in [0,100], got {v}");
		return v;
	}

	// The slot key for a percentile argument — the argument's source text, so every percentile over the
	// SAME expression shares ONE window (arg/rn/cnt) in the pre-stage.
	static string PercentileArgKey(Expression e) => e.ToString().Trim();

	// The nearest-rank expression over the group's non-null count: MAX(1, ceil(cnt·P/100)) in pure INTEGER
	// arithmetic (SQLite `/` on integers is integer division; no ceil()/max() scalar needed). P is a
	// compile-time constant, so the clamp resolves statically: P=0 → the constant rank 1 (the min); for
	// P>0 and cnt≥1 the ceiling form (cnt·PN + D−1) / D is already ≥ 1, and for cnt=0 (all-null group) the
	// unclamped rank matches NO ROW_NUMBER — but rank 1 then picks a NULL value anyway, so both clamp arms
	// yield null identically. Integral P uses the exact (cnt·P + 99)/100; a fractional P scales by 10^6
	// ((cnt·P·10^6 + 10^8−1) / 10^8), exact for any literal with ≤6 fractional digits.
	static Expr NearestRankExpr(Expr cnt, double p)
	{
		if (p == 0)
			return Expr.Constant(1L);
		if (p == Math.Floor(p))
			return Expr.Divide(
				Expr.Add(Expr.Multiply(cnt, Expr.Constant((long)p)), Expr.Constant(99L)),
				Expr.Constant(100L));
		var pn = (long)Math.Round(p * 1_000_000);
		const long d = 100_000_000;
		return Expr.Divide(
			Expr.Add(Expr.Multiply(cnt, Expr.Constant(pn)), Expr.Constant(d - 1)),
			Expr.Constant(d));
	}

	// Collects the DISTINCT percentile() argument expressions of a summarize (keyed by source text), each
	// compiled to its storage form over the CURRENT stage — the inputs ApplyWindowStage turns into windowed
	// arg/rn/cnt columns. Every call in the element is considered, INCLUDING one nested inside a scalar over an
	// aggregate (`round(percentile(x, 99), 0)`): an unstaged percentile would take the DuckDb-native arm on
	// SQLite. Validates arity/P here too, so a bad percentile errors eagerly even before the pre-stage is built.
	// Empty when the summarize has no percentile aggregate.
	static List<(string Key, Expr Storage)> CollectPercentileArgs(
		SummarizeOperator op, ScalarContext ctx, ParamExpr rowParam, SqlStage stage, DateTime now)
	{
		var result = new List<(string Key, Expr Storage)>();
		var seen = new HashSet<string>(StringComparer.Ordinal);
		foreach (var element in op.Aggregates)
			foreach (var call in FunctionCalls(element.Element))
			{
				if (call.Name.SimpleName != "percentile")
					continue;
				var args = call.ArgumentList.Expressions;
				if (args.Count != 2)
					throw new UnsupportedKqlException($"percentile() takes exactly 2 arguments (expr, percentile), got {args.Count}");
				PercentileLiteral(args[1].Element);
				var key = PercentileArgKey(args[0].Element);
				if (!seen.Add(key))
					continue;
				if (!TryCompileStorage(args[0].Element, ctx, out var storage))
					continue; // unreachable (TryCompileStorage throws or succeeds); keeps the call-shape uniform
				result.Add((key, storage));
			}
		return result;
	}

	// The window pre-stage (the raw FromSql window splice, the same proven mechanism as mv-expand): wraps the
	// summarize input into ONE windowed subquery carrying, per distinct percentile argument,
	//   __rn  = ROW_NUMBER() OVER (PARTITION BY <group keys> ORDER BY (arg IS NULL), arg)   — nulls LAST
	//   __cnt = COUNT(arg)   OVER (PARTITION BY <group keys>)                               — nulls EXCLUDED
	// so a percentile reduces to a conditional MAX over the group (nearest-rank row pick, see TrySummarizeAgg),
	// and per arg_max/arg_min call one more
	//   __rn  = ROW_NUMBER() OVER (PARTITION BY <group keys> ORDER BY (max IS NULL), max DESC|ASC, tie-break)
	// so the arg pick becomes MAX(CASE WHEN __rn = 1 THEN <returned column> END) (see ArgAggs). Mechanism:
	// project every stage column (passthrough — other aggregates recompile over the emitted stage unchanged) +
	// the KEY storage exprs + every expression the windows need; render that projection to SQL via ToSqlQuery;
	// remap the engine's own parameter tokens; splice as a self-parenthesized
	// `( WITH sub(C0..Cn) AS (upstream) SELECT …, windows FROM sub )` CTE (positional renaming — immune to
	// linq2db's inner aliases). PARTITION BY uses the EMITTED key columns and the rebound GROUP BY keys read
	// those SAME columns (Expr.Property), so the window partition and the group are exactly the same sets.
	// A no-`by` summarize passes ZERO keys: the windows span the whole input.
	// Why raw SQL and not Sql.Ext.RowNumber().Over(): the linq2db window-function API resists composing over
	// runtime-emitted row types inside a downstream GroupBy; the raw splice is the mechanism mv-expand already
	// proved end-to-end (nesting, parameters, downstream composition in SQL).
	static (SqlStage Stage, List<SqlCol> Keys, Dictionary<string, PercentileSlot>? Pctl, Dictionary<string, ArgSlot>? Arg,
		ParamExpr X, ScalarContext Ctx)
		ApplyWindowStage(SqlStage stage, List<SqlCol> keys, List<(string Key, Expr Storage)> pcts, List<ArgCall> argCalls,
			ParamExpr x, ScalarContext ctx, DateTime now)
	{
		var n = stage.Columns.Count;

		// pre projection: passthrough C0..C{n-1}, then the key/arg storage exprs. A key/arg that is the SAME
		// expression as an existing projected column REUSES that ordinal instead of appending a duplicate —
		// linq2db DEDUPLICATES identical select expressions (a duplicate would shrink the emitted column list
		// under the positional CTE rename and break `sub(C0..Cn)`). Expression identity = the compiled tree's
		// ToString (all exprs compile over the same param/context, so equal trees print equally); a MISSED
		// match fails loudly (column-count mismatch), never silently.
		var subCols = stage.Columns
			.Select(c => new SqlCol(c.Name, c.ClrType, ctx.ResolveColumn(c.Name)))
			.ToList();
		var byExpr = new Dictionary<string, int>(StringComparer.Ordinal);
		for (var i = 0; i < subCols.Count; i++)
			byExpr.TryAdd(subCols[i].Storage.ToString(), i);

		int AddOrReuse(string name, Type logical, Expr storage)
		{
			var k = storage.ToString();
			if (byExpr.TryGetValue(k, out var ord))
				return ord;
			subCols.Add(new SqlCol(name, logical, storage));
			byExpr[k] = subCols.Count - 1;
			return subCols.Count - 1;
		}

		var keyOrds = keys.Select((key, j) => AddOrReuse("__pk" + j, key.LogicalType, key.Storage)).ToList();
		var argOrds = pcts.Select((p, k) => AddOrReuse("__pa" + k, p.Storage.Type, p.Storage)).ToList();
		// per arg call: the order-key column, then each returned expression's column — same reuse rule, so two
		// arg_max over the same expression share one pre-stage column.
		var pickOrds = argCalls.Select((c, k) =>
		{
			var ords = new List<int> { AddOrReuse("__pm" + k, c.MaxLogical, c.Maximized) };
			for (var j = 0; j < c.Returns.Count; j++)
				ords.Add(AddOrReuse($"__pr{k}_{j}", c.Returns[j].Logical, c.Returns[j].Storage));
			return ords.ToArray();
		}).ToList();
		var pre = BuildEmittedStage(stage.Query, stage.ElementType, x, subCols, distinct: false, now);

		// upstream SQL + params (identical to the mv-expand splice: PUBLIC ToSqlQuery, token remap, brace escape).
		var (upstreamSql, pars) = RenderSubquery(ToSqlQueryReflective(pre.Query));

		var m = subCols.Count;
		var partition = keys.Count == 0
			? ""
			: "PARTITION BY " + string.Join(", ", keyOrds.Select(o => $"sub.C{o}"));
		var sep = partition.Length == 0 ? "" : " ";
		var selects = Enumerable.Range(0, m).Select(i => $"sub.C{i} AS C{i}").ToList();
		var outFields = subCols.Select((c, i) => ($"C{i}", c.Storage.Type)).ToList();
		var outCols = subCols.Select(c => (c.Name, c.LogicalType)).ToList();
		var next = m;
		Dictionary<string, PercentileSlot>? slots = null;
		for (var k = 0; k < pcts.Count; k++)
		{
			var a = argOrds[k];   // the arg column's ordinal
			var rnOrd = next++;
			var cntOrd = next++;
			selects.Add($"ROW_NUMBER() OVER ({partition}{sep}ORDER BY (sub.C{a} IS NULL), sub.C{a}) AS C{rnOrd}");
			selects.Add($"COUNT(sub.C{a}) OVER ({partition}) AS C{cntOrd}");
			outFields.Add(($"C{rnOrd}", typeof(long)));
			outFields.Add(($"C{cntOrd}", typeof(long)));
			outCols.Add(($"__prn{k}", typeof(long)));
			outCols.Add(($"__pcnt{k}", typeof(long)));
			(slots ??= new Dictionary<string, PercentileSlot>(StringComparer.Ordinal))[pcts[k].Key] =
				new PercentileSlot($"C{a}", $"C{rnOrd}", $"C{cntOrd}", subCols[a].Storage.Type);
		}

		// arg_max/arg_min: ROW_NUMBER() = 1 is the WINNING row of the group. Two deliberate clauses:
		//  - (max IS NULL) FIRST puts nulls LAST, so a non-null row always beats a null one — and a group whose
		//    values are ALL null still picks a row (Kusto returns a row there, with null values, not zero rows);
		//  - the tie-break orders by EVERY passthrough column ascending (nulls last, spelled out because SQLite
		//    and DuckDB disagree on bare-NULL placement), which makes equal maxima resolve to the FIRST row in
		//    input order — `events`' first column is its monotonic identity Id — and keeps the two backends
		//    bit-identical instead of leaving ties to each engine's sorter.
		// A tie on EVERY projected column is the only case the ordering cannot settle, and it needs no
		// settling: the row PICK there is genuinely the engine's choice, but every returned expression is a
		// pure function of the projected columns, so any row that ties on all of them carries VALUE-IDENTICAL
		// results — the answer stays deterministic as values even when the picked row is not. Read the
		// guarantee as "which row the engine picks" (pinned where the projection keeps a unique column),
		// never as "which values come out" (pinned always).
		var tieBreak = n == 0
			? ""
			: ", " + string.Join(", ", Enumerable.Range(0, n).Select(i => $"(sub.C{i} IS NULL), sub.C{i}"));
		Dictionary<string, ArgSlot>? argSlots = null;
		for (var k = 0; k < argCalls.Count; k++)
		{
			var c = argCalls[k];
			var ords = pickOrds[k];
			var rnOrd = next++;
			var dir = c.Max ? "DESC" : "ASC";
			selects.Add(
				$"ROW_NUMBER() OVER ({partition}{sep}ORDER BY (sub.C{ords[0]} IS NULL), sub.C{ords[0]} {dir}{tieBreak}) AS C{rnOrd}");
			outFields.Add(($"C{rnOrd}", typeof(long)));
			outCols.Add(($"__arn{k}", typeof(long)));
			var picks = new List<ArgPick> { new(c.MaxName, $"C{ords[0]}", c.MaxLogical) };
			for (var j = 0; j < c.Returns.Count; j++)
				picks.Add(new ArgPick(c.Returns[j].Name, $"C{ords[j + 1]}", c.Returns[j].Logical));
			(argSlots ??= new Dictionary<string, ArgSlot>(StringComparer.Ordinal))[c.Key] = new ArgSlot($"C{rnOrd}", picks);
		}

		var cteCols = string.Join(", ", Enumerable.Range(0, m).Select(i => "C" + i));
		var sql = $"( WITH sub({cteCols}) AS ( {upstreamSql} ) SELECT {string.Join(", ", selects)} FROM sub )";

		var outRowType = EmitRowType(outFields);
		var dc = ((LinqToDB.Internal.Linq.IExpressionQuery)pre.Query).DataContext;
		var query = FromSqlReflective(outRowType, dc, sql, pars);
		var newStage = MakeEmittedStage(query, outRowType, outCols, now);

		// Rebind: the caller's param/context move to the windowed row; the GROUP BY keys become plain reads
		// of the emitted key columns (the very columns the window partitioned by).
		var newX = Expr.Parameter(outRowType, "x");
		var newCtx = newStage.MakeContext(newX);
		var newKeys = keys
			.Select((key, j) => new SqlCol(key.Name, key.LogicalType, Expr.Property(newX, $"C{keyOrds[j]}")))
			.ToList();
		return (newStage, newKeys, slots, argSlots, newX, newCtx);
	}

	// Resolves a KqlAggregateExpressions custom-aggregate ([Sql.Extension] IsAggregate) method for the
	// element type. The method is an extension over IEnumerable<T> ({source} = the ExprParameter element),
	// so the transformer invokes it as a static one-arg call over `g.Select(x => selector)`.
	static MethodInfo AggExtM(string name, Type elem) =>
		typeof(KqlAggregateExpressions).GetMethod(name, BindingFlags.Public | BindingFlags.Static)!
			.MakeGenericMethod(elem);

	// --- Enumerable/Queryable aggregate method resolvers (the aggregate exprs sit inside the GROUP BY
	// Select projection, on the IGrouping, so linq2db translates them to COUNT/SUM/MIN/MAX/AVG/COUNT DISTINCT
	// and EnumerableQuery evaluates them in-memory). ---

	static MethodInfo EnumM(string name, int genericArity, params Type[] typeArgs) =>
		typeof(Enumerable).GetMethods()
			.Single(m => m.Name == name && m.IsGenericMethodDefinition && m.GetGenericArguments().Length == genericArity
				&& m.GetParameters().Length == 1)
			.MakeGenericMethod(typeArgs);

	static MethodInfo SumM(Type source, Type sel) => SelectorAgg("Sum", source, sel);
	static MethodInfo AvgM(Type source, Type sel) => SelectorAgg("Average", source, sel);

	// Sum/Average: Xxx<TSource>(IEnumerable<TSource>, Func<TSource, sel>) — generic arity 1, selector return == sel.
	static MethodInfo SelectorAgg(string name, Type source, Type sel) =>
		typeof(Enumerable).GetMethods()
			.Single(m => m.Name == name && m.IsGenericMethodDefinition && m.GetGenericArguments().Length == 1
				&& m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.IsGenericType
				&& m.GetParameters()[1].ParameterType.GetGenericArguments().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments()[1] == sel)
			.MakeGenericMethod(source);

	// Min/Max: Xxx<TSource, TResult>(IEnumerable<TSource>, Func<TSource, TResult>) — generic arity 2, Func selector.
	static MethodInfo MinMaxSelM(string name, Type source, Type result) =>
		typeof(Enumerable).GetMethods()
			.Single(m => m.Name == name && m.IsGenericMethodDefinition && m.GetGenericArguments().Length == 2
				&& m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.IsGenericType
				&& m.GetParameters()[1].ParameterType.GetGenericArguments().Length == 2)
			.MakeGenericMethod(source, result);

	static MethodInfo SelectM(Type source, Type result) =>
		typeof(Enumerable).GetMethods()
			.Single(m => m.Name == "Select" && m.GetGenericArguments().Length == 2 && m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments().Length == 2)
			.MakeGenericMethod(source, result);

	static MethodInfo WhereM(Type source) =>
		typeof(Enumerable).GetMethods()
			.Single(m => m.Name == "Where" && m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments().Length == 2)
			.MakeGenericMethod(source);

	static IQueryable DynGroupBy(IQueryable source, Type sourceType, Type keyType, LambdaExpr keySelector)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "GroupBy" && m.GetGenericArguments().Length == 2 && m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments()[0].GetGenericArguments().Length == 2)
			.MakeGenericMethod(sourceType, keyType);
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression, Expr.Quote(keySelector)));
	}

	// storage-value → logical-value converter, derived from the LOGICAL type: instants (epoch-ms long) →
	// DateTime; durations (ticks long) → TimeSpan; else identity. Null-safe. The single storage→logical seam.
	static Func<object?, object?> StorageToLogical(Type logicalType)
	{
		var nn = KqlScalar.NonNullable(logicalType);
		if (nn == typeof(DateTime))
			return v => v is null ? null : KqlSqlExpressions.FromUnixMs(Convert.ToInt64(v));
		if (nn == typeof(TimeSpan))
			return v => v is null ? null : TimeSpan.FromTicks(Convert.ToInt64(v));
		return v => v;
	}

	// --- runtime-typed Queryable composition helpers (the proven spike mechanism) ---

	static IQueryable DynSelect(IQueryable source, Type inType, Type outType, LambdaExpr selector)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Select"
				&& m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.GetGenericArguments()[0].GetGenericArguments().Length == 2)
			.MakeGenericMethod(inType, outType);
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression, Expr.Quote(selector)));
	}

	static IQueryable DynDistinct(IQueryable source, Type elementType)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Distinct" && m.GetParameters().Length == 1)
			.MakeGenericMethod(elementType);
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression));
	}

	static IQueryable DynTake(IQueryable source, Type elementType, int count)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Take" && m.GetParameters().Length == 2 && m.GetParameters()[1].ParameterType == typeof(int))
			.MakeGenericMethod(elementType);
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression, Expr.Constant(count)));
	}

	// UNION ALL with a constant row (linq2db renders it as a literal SELECT branch). The value is placed into an
	// ARRAY of the stage's element type — the type the Concat overload is closed over.
	static IQueryable DynConcat(IQueryable source, Type elementType, object? value)
	{
		var method = typeof(Queryable).GetMethods()
			.Single(m => m.Name == "Concat" && m.GetParameters().Length == 2
				&& m.GetParameters()[1].ParameterType.IsGenericType
				&& m.GetParameters()[1].ParameterType.GetGenericTypeDefinition() == typeof(IEnumerable<>))
			.MakeGenericMethod(elementType);
		var typed = Array.CreateInstance(elementType, 1);
		typed.SetValue(value, 0);
		var constants = Expr.Constant(typed, typeof(IEnumerable<>).MakeGenericType(elementType));
		return source.Provider.CreateQuery(Expr.Call(method, source.Expression, constants));
	}

	// OrderBy/ThenBy(+Descending). For a STRING key, uses the 3-arg IComparer overload with
	// StringComparer.Ordinal (ordinal on EnumerableQuery; ignored by linq2db → SQLite BINARY = ordinal).
	static IQueryable DynOrderBy(IQueryable source, Type elementType, LambdaExpr keySelector, Type keyType, bool descending, bool isThen)
	{
		var name = (isThen, descending) switch
		{
			(false, false) => "OrderBy",
			(false, true) => "OrderByDescending",
			(true, false) => "ThenBy",
			(true, true) => "ThenByDescending",
		};
		if (keyType == typeof(string))
		{
			var m3 = typeof(Queryable).GetMethods()
				.Single(m => m.Name == name && m.GetParameters().Length == 3)
				.MakeGenericMethod(elementType, keyType);
			return source.Provider.CreateQuery(Expr.Call(m3, source.Expression, Expr.Quote(keySelector),
				Expr.Constant(StringComparer.Ordinal, typeof(IComparer<string>))));
		}
		var m2 = typeof(Queryable).GetMethods()
			.Single(m => m.Name == name && m.GetParameters().Length == 2)
			.MakeGenericMethod(elementType, keyType);
		return source.Provider.CreateQuery(Expr.Call(m2, source.Expression, Expr.Quote(keySelector)));
	}

	// Structural-equality base for every runtime-emitted projection row: linq2db ignores it (SQL does value
	// comparison in the engine); EnumerableQuery uses it so in-memory .Distinct() also dedups by value.
	public abstract class DynRow
	{
		public override bool Equals(object? obj)
		{
			if (obj is null || obj.GetType() != GetType())
				return false;
			foreach (var p in GetType().GetProperties())
				if (!Equals(p.GetValue(this), p.GetValue(obj)))
					return false;
			return true;
		}

		public override int GetHashCode()
		{
			var h = new HashCode();
			foreach (var p in GetType().GetProperties())
				h.Add(p.GetValue(this));
			return h.ToHashCode();
		}
	}

	static readonly ModuleBuilder DynModule =
		AssemblyBuilder.DefineDynamicAssembly(new AssemblyName("KqlSqlComposition"), AssemblyBuilderAccess.Run)
			.DefineDynamicModule("main");

	// Emits a public class (deriving from DynRow) with one public auto-property per (name, STORAGE type).
	static Type EmitRowType(IReadOnlyList<(string Name, Type StorageType)> fields)
	{
		var tb = DynModule.DefineType(
			"Row_" + Guid.NewGuid().ToString("N")[..12],
			TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.AutoLayout | TypeAttributes.AnsiClass,
			typeof(DynRow));
		tb.DefineDefaultConstructor(MethodAttributes.Public);
		foreach (var (fname, ftype) in fields)
		{
			var fb = tb.DefineField("_" + fname, ftype, FieldAttributes.Private);
			var pb = tb.DefineProperty(fname, PropertyAttributes.None, ftype, null);
			var getter = tb.DefineMethod("get_" + fname,
				MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig, ftype, Type.EmptyTypes);
			var gil = getter.GetILGenerator();
			gil.Emit(OpCodes.Ldarg_0);
			gil.Emit(OpCodes.Ldfld, fb);
			gil.Emit(OpCodes.Ret);
			pb.SetGetMethod(getter);
			var setter = tb.DefineMethod("set_" + fname,
				MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig, null, [ftype]);
			var sil = setter.GetILGenerator();
			sil.Emit(OpCodes.Ldarg_0);
			sil.Emit(OpCodes.Ldarg_1);
			sil.Emit(OpCodes.Stfld, fb);
			sil.Emit(OpCodes.Ret);
			pb.SetSetMethod(setter);
		}
		return tb.CreateType();
	}

	// Streams a runtime-element-typed IQueryable to logical object?[] rows via the SAME linq2db
	// AsAsyncEnumerable path StreamRecordRows uses (real SQL on linq2db; sync fallback on EnumerableQuery).
	static IAsyncEnumerable<object?[]> AsAsyncRows(IQueryable query, Type elementType, Func<object, object?[]> toRow)
	{
		var m = typeof(KqlTransformer)
			.GetMethod(nameof(AsAsyncRowsGeneric), BindingFlags.NonPublic | BindingFlags.Static)!
			.MakeGenericMethod(elementType);
		// Reflection must supply the [EnumeratorCancellation] ct even though it defaults; None is correct —
		// the real token is injected at enumeration via WithCancellation, which [EnumeratorCancellation] honors.
		return (IAsyncEnumerable<object?[]>)m.Invoke(null, [query, toRow, CancellationToken.None])!;
	}

	static async IAsyncEnumerable<object?[]> AsAsyncRowsGeneric<TRow>(
		IQueryable<TRow> query, Func<object, object?[]> toRow, [EnumeratorCancellation] CancellationToken ct = default)
	{
		await foreach (var o in query.AsAsyncEnumerable().WithCancellation(ct).ConfigureAwait(false))
			yield return toRow(o!);
	}
}
