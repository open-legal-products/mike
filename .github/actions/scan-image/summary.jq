# Markdown summary of a Grype JSON report. Arguments: $name, $watch (a regex
# of package names, or "").

def serious: .severity == "High" or .severity == "Critical";
def rank: {"Critical": 0, "High": 1, "Medium": 2, "Low": 3, "Negligible": 4}[.severity] // 5;

[.matches[]
  | {id: .vulnerability.id, severity: .vulnerability.severity,
     package: .artifact.name, version: .artifact.version,
     fixed: (.vulnerability.fix.state == "fixed"),
     fix: (.vulnerability.fix.versions // [] | join(", "))}]
| unique_by(.id + " " + .package) as $all
| [$all[] | select(serious and .fixed)] as $failing
| [$all[] | select(serious and (.fixed | not))] as $open
| (if $watch == "" then [] else [$all[] | select(.package | test($watch))] | unique_by(.id) end) as $watched
| "### Image scan: \($name)",
  "",
  "**Fails the build** (high or critical, fix available): \($failing | length)",
  "",
  (if ($failing | length) > 0 then
     "| Finding | Severity | Package | Installed | Fixed in |",
     "|---|---|---|---|---|",
     ($failing | sort_by(rank, .package)[] | "| \(.id) | \(.severity) | \(.package) | \(.version) | \(.fix) |"),
     ""
   else empty end),
  "**No fix yet** (high or critical): \($open | length) in \($open | map(.package) | unique | length) packages. Each needs the decision in `.github/grype.yaml`; the full list is in this run's artifact.",
  "",
  (if ($open | length) > 0 then
     ($open | group_by(.package) | map({package: .[0].package, count: length}) | sort_by(-.count)
       | .[:15] | map("\(.package) (\(.count))") | "Most affected: " + join(", ") + "."),
     ""
   else empty end),
  (if $watch != "" then
     "**Packages that open untrusted files** (every severity, fixed or not): \($watched | length)",
     "",
     (if ($watched | length) > 0 then
        ($watched | group_by(.severity) | sort_by(.[0] | rank) | map("\(length) \(.[0].severity)") | join(", ") + "."),
        "",
        ($watched | sort_by(rank, .id) | .[:40] | map("\(.id) (\(.severity))") | join(", ") + (if ($watched | length) > 40 then ", …" else "" end)),
        ""
      else empty end)
   else empty end)
