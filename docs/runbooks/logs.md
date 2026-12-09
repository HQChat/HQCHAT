# Logs

Every host (app, mqtt, sim) sends its journal to Better Stack: the hqcat
services, nginx, EMQX, sshd, the kernel (including the firewall's
`hqcat egress refused` lines) and auditd's records. Search and dashboards are
then on Better Stack's site, including the sim node's dashboard (below). The
journal on each host still keeps everything.

```
journald ──► Vector (scrub) ──HTTPS──► Better Stack source ──► search, dashboards
```

The weekly review reads each host's own journal instead: [log review](log-review.md).

The configuration is `infra/nixos/modules/logs.nix` and `logs-vector.nix`.
`nix build .#checks.x86_64-linux.logs` runs its tests.

## What leaves the host

Each line becomes one event with seven fields, and nothing else from the journal:

| Field | |
|---|---|
| `dt` | When it was logged |
| `message` | The line, with public addresses replaced (below) |
| `level` | `emerg` … `debug`, from the journal priority |
| `unit` | The systemd unit (`hqcat-server.service`, `sshd.service`, …), else the syslog identifier (`audisp-syslog`, `kernel`) |
| `host`, `role`, `environment` | Which machine |

The hqcat services also redact secrets before they log (`services/common/src/scrub.ts`).

**Addresses.** Every public IPv4 or IPv6 address in a message becomes
`ip-` followed by 12 hex digits of its HMAC-SHA256 under today's key. During
one UTC day an address always gets the same pseudonym, so repeated failures
from one source can be followed. At 00:00 UTC the key is replaced and the old
one deleted, so pseudonyms from different days cannot be linked, and nobody,
us included, can turn one back into an address. The key exists only in
`/run/hqcat-log-key` (memory), made by `hqcat-log-key.service`. Addresses in
our own ranges (10/8, 172.16/12, 192.168/16, loopback, link-local) are kept.
To see the raw address for an incident, read the host's own journal
(`journalctl`) the same day.

If Better Stack is unreachable, Vector holds up to 256 MiB on disc
(`/var/lib/vector`) and sends it later.

## Setting it up

1. In Better Stack (Telemetry → Sources → Connect source), create one source
   per environment: platform **Vector**. Production's source is in the US
   (us-west-2), because choosing the EU region needs a paid plan. If the region
   changes, so must the privacy page's "server logs" section. Note its **ingesting
   host** (`s….eu-….betterstackdata.com`) and its **source token**. The token
   can only send logs, not read them.
2. Put the host in the environment file (`infra/environments/<env>.json`):

   ```json
   "logs": { "host": "s123456.eu-nbg-2.betterstackdata.com" }
   ```

3. Store the token on the GitHub Environment, never in the repository:

   ```
   gh secret set LOG_INGEST_TOKEN --env <environment>
   ```

4. Deploy. Within two minutes of the bundle landing, `systemctl status vector`
   on each host is active, and the source in Better Stack shows lines from
   `app`, `mqtt` and `sim`.

Rotating the token means repeating steps 1 (a new token on the same source)
and 3, then deploying. Each host restarts Vector when its bundle changes.

## The sim dashboard

Once an hour the sim node logs one line per sim, plus one for the whole fleet
(`sim` = `all`):

```
[sim] report {"sim":"all","hour":"…","uptimePct":99.5,"pingsSent":412,"lost":0,"ms_rtt_hqn_online_p95":310,…}
```

Vector turns it into a `sim_report` object on the event. Its fields are the
row's `windowMs` and `uptimePct`, every counter by its name with `.` written
`_` (`delivery.text.sent` → `delivery_text_sent`), and every latency bucket as
`ms_<bucket>_{n,p50,p95,p99,max}` (`rtt.hqn.online` → `ms_rtt_hqn_online_p95`).
`docs/runbooks/sim.md` lists the counters and buckets. The same numbers are
in `sim_reports` in the database.

Dashboards chart metrics, not raw lines. Set them up once:

1. **Source → Extract metrics:** add a label `sim` from `sim_report.sim`, then
   one metric for each field you want to chart, with its JSON path and an
   aggregation. A starting set:

   | Metric | JSON path | Aggregation |
   |---|---|---|
   | `sim_uptime` | `sim_report.uptimePct` | avg, min |
   | `sim_rtt_hqn_p95` | `sim_report.ms_rtt_hqn_online_p95` | avg, max |
   | `sim_rtt_wss_p95` | `sim_report.ms_rtt_wss_online_p95` | avg, max |
   | `sim_rtt_offline_p95` | `sim_report.ms_rtt_hqn_offline_p95` | avg, max |
   | `sim_reconnect_p95` | `sim_report.ms_connect_drop_p95` | avg, max |
   | `sim_pings` | `sim_report.pingsSent` | sum |
   | `sim_lost` | `sim_report.lost` | sum |
   | `sim_late` | `sim_report.late` | sum |
   | `sim_corrupted` | `sim_report.corrupted` | sum |
   | `sim_real_users` | `sim_report.realUsers` | max |

2. **Dashboards → Create dashboard** "Sim node". Add one chart per question,
   using the SQL editor. This is uptime by sim. Better Stack's editor lists the
   exact column name each metric's aggregation got, so adjust
   `sim_uptime_avg` if it differs:

   ```sql
   SELECT {{time}} AS time,
     avgMerge(sim_uptime_avg) AS value,
     label('sim') AS series
   FROM {{source}}
   WHERE dt BETWEEN {{start_time}} AND {{end_time}}
   GROUP BY time, series
   ```

   For the fleet alone, add `AND label('sim') = 'all'`. Suggested charts:
   uptime by sim; round-trip p95, hqn/1 against WebSocket (`all`); lost, late
   and corrupted against pings sent (`all`); reconnect p95; real users echoed.

3. Add the two alerts in [sim.md](sim.md#alerts): any `[sim] slo breach`
   line, and no `[sim] report` line for 90 minutes (the sim node is down). The
   sim node judges its objectives itself, so no alert needs thresholds here.

## Useful searches

| Question | Search in Live tail |
|---|---|
| Errors anywhere | `level:error` |
| The server | `unit:"hqcat-server.service"` |
| Failed sign-in proofs | `"[auth]"` |
| SSH logins | `unit:"sshd.service"` |
| Changes to secrets, SSH or the system profile (auditd) | `unit:"audisp-syslog"` |
| Blocked outbound traffic | `"hqcat egress refused"` |
| Sim hourly reports | `"[sim] report"` |
| Sim objectives missed or met again | `"[sim] slo"` |
