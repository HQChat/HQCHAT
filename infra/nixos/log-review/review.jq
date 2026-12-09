# The journal part of `hqcat-log-review` (docs/runbooks/log-review.md): reads
# `journalctl -o json` lines and prints what a reviewer looks at, grouped and
# counted. Run as `jq -nr --arg host H --arg since S -f review.jq`.

def msg: (.MESSAGE // "") | if type == "array" then implode else tostring end;
def ident: .SYSLOG_IDENTIFIER // "";
# PID 1 logs as init.scope; "systemd" says more to a reader.
def unit: if ._SYSTEMD_UNIT == "init.scope" then "systemd" else ._SYSTEMD_UNIT // .SYSLOG_IDENTIFIER // "?" end;
def prio: (.PRIORITY // "6") | tonumber;
def at: (.__REALTIME_TIMESTAMP // "0") | tonumber / 1000000 | floor | strftime("%Y-%m-%d %H:%M");
def bump($k): .[$k] = ((.[$k] // 0) + 1);
# Numbers and long hex become placeholders, so one recurring error is one line.
def shape: gsub("[0-9a-fA-F]{8,}"; "…") | gsub("[0-9]+"; "N") | .[0:160];
# Lists stop growing at $n entries: a review reads the first ones, then the counts.
def keep($item; $n): if length < $n then . + [$item] else . end;
# A capture that may not match; every update below must yield a state, never nothing.
def field($re; $name): [capture($re) | .[$name]] | first // "?";
def top($n): to_entries | sort_by(-.value, .key) | .[0:$n];
def counted: map("\(.key) ×\(.value)") | join(", ");
def section($title; $lines): "\n\n\($title)\n" + (if ($lines | length) == 0 then "  none" else ($lines | map("  " + .) | join("\n")) end);

reduce inputs as $e (
  { lines: 0, first: null, last: null, boots: {}, ssh: [], refused: 0, refusedFrom: {}, sudo: [],
    switches: [], secrets: [], failed: {}, oom: [], egress: {}, errors: {}, auth: 0, watch: [], slo: [] };
  ($e | msg) as $m | ($e | ident) as $id | ($e | at) as $t |
  .lines += 1
  | .first = (.first // $t) | .last = $t
  | .boots[$e._BOOT_ID // "?"] = true
  | if ($id == "sshd" or $id == "sshd-session") then
      if ($m | test("^Accepted ")) then
        ([$m | capture("^Accepted \\S+ for (?<user>\\S+) from (?<from>\\S+) port \\d+ [^\\s:]+(?:: (?<key>.*))?")] | first
          // { user: "?", from: "?" }) as $c
        | .ssh |= keep("\($t)  \($c.user) from \($c.from)  \($c.key // "")"; 200)
      elif ($m | test("^(Invalid user \\S* from |Connection closed by authenticating user |Disconnected from authenticating user |error: maximum authentication attempts exceeded)")) then
        .refused += 1
        | ($m | field("(?<ip>[0-9a-fA-F.:]+) port \\d+"; "ip")) as $ip
        | .refusedFrom |= bump($ip)
      else . end
    elif $id == "sudo" then .sudo |= keep("\($t)  \($m)"; 50)
    elif ($m | test("^switching to system configuration ")) then .switches |= keep("\($t)  \($m | sub("^switching to system configuration "; ""))"; 200)
    elif ($e._SYSTEMD_UNIT == "hqcat-secrets-sync.service" and ($m | test("^(updated |refusing |the bundle |no age identity)"))) then
      .secrets |= keep("\($t)  \($m)"; 50)
    elif ($id == "systemd" and ($m | test(": Failed with result "))) then .failed |= bump($m | sub(": Failed with result .*"; ""))
    elif ($m | test("Out of memory: Killed process|oom-kill:")) then .oom |= keep("\($t)  \($m[0:200])"; 20)
    elif ($m | test("hqcat egress refused: ")) then
      ($m | field("DST=(?<v>\\S+)"; "v")) as $dst
      | ($m | field("PROTO=(?<v>\\S+)"; "v")) as $proto
      | ($m | field("DPT=(?<v>\\d+)"; "v")) as $port
      | .egress |= bump("\($dst):\($port)/\($proto)")
    else . end
  | if ($m | test("\\[auth\\]")) and ($e | prio) <= 4 then .auth += 1 else . end
  | if ($m | test("^\\[watch\\] .* unhealthy")) then .watch |= keep("\($t)  \($m[0:200])"; 20) else . end
  | if ($m | test("^\\[sim\\] slo breach ")) then .slo |= keep("\($t)  \($m | sub("^\\[sim\\] slo breach "; ""))"; 50) else . end
  | if ($e | prio) <= 3 then
      ($e | unit) as $u
      | .errors[$u].count += 1
      | .errors[$u].shapes |= bump($m | shape)
    else . end
)
| "hqcat log review: \($host), since \($since)"
  + "\njournal: \(.lines) lines"
  + (if .first then ", \(.first) to \(.last) UTC, \(.boots | length) boot(s)" else "" end)
  + section("SSH sign-ins (\(.ssh | length))"; .ssh)
  + section("SSH attempts refused (\(.refused))";
      if .refused == 0 then [] else ["from \(.refusedFrom | length) address(es); most: \(.refusedFrom | top(5) | counted)"] end)
  + section("sudo (\(.sudo | length))"; .sudo)
  + section("System switches, i.e. deploys and rollbacks (\(.switches | length))"; .switches)
  + section("Secret bundle changes (\(.secrets | length))"; .secrets)
  + section("Units that failed"; .failed | top(20) | map("\(.key) ×\(.value)"))
  + section("Out-of-memory kills (\(.oom | length))"; .oom)
  + section("Outbound traffic refused (\(.egress | add // 0))"; .egress | top(10) | map("\(.key) ×\(.value)"))
  + section("Broker watch alerts (\(.watch | length))"; .watch)
  + section("Sim objectives missed (\(.slo | length))"; .slo)
  + "\n\nSign-in proof warnings ([auth]): \(.auth)"
  + section("Errors by unit";
      .errors | to_entries | sort_by(-.value.count, .key)
      | map("\(.key): \(.value.count)", (.value.shapes | top(5) | .[] | "  ×\(.value) \(.key)")))
