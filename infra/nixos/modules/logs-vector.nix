# Vector's configuration for log shipping (./logs.nix), as a plain function so
# the check in infra/nixos/tests/logs.nix runs the same transform it ships.
#
#   journald (every unit, the kernel, auditd through audisp-syslog)
#     └─ scrub: a fixed set of fields; public addresses become pseudonyms
#         └─ Better Stack over HTTPS, bearer token, disk buffer
#
# `credentials` is the directory Vector reads its two secrets from, one file
# each: `ingest_token` (Better Stack's source token) and `hmac_key` (today's
# pseudonym key, hex). Secrets are substituted when Vector loads the file, so
# neither is in the Nix store.
{
  role,
  environment,
  host,
  credentials,
}:
let
  vrl = ''
    msg = string(.message) ?? ""
    prio = to_int(.PRIORITY) ?? 6
    key = "SECRET[creds.hmac_key]"
    private = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16"]

    # The sim's hourly report (services/server/src/sim/report.ts logLine):
    # its fields, for the sim dashboard. Counts and milliseconds only.
    sim = null
    if starts_with(msg, "[sim] report ") {
      sim = object(parse_json(slice!(msg, 13)) ?? null) ?? null
    }

    # A public address becomes `ip-` and 12 hex digits of its HMAC under
    # today's key: one address keeps one pseudonym for the day, and the key is
    # gone the next. Addresses inside our own networks stay as they are.
    msg = replace_with(msg, r'\b(?:\d{1,3}\.){3}\d{1,3}\b') -> |m| {
      if ip_cidr_contains(private, m.string) ?? false {
        m.string
      } else {
        "ip-" + slice!(encode_base16(hmac(m.string, key)), 0, 12)
      }
    }
    msg = replace_with(msg, r'(?i)\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?') -> |m| {
      "ip-" + slice!(encode_base16(hmac(downcase(m.string), key)), 0, 12)
    }

    levels = ["emerg", "alert", "crit", "error", "warn", "notice", "info", "debug"]
    . = {
      "dt": .timestamp,
      "message": msg,
      "level": get(levels, [prio]) ?? "info",
      "unit": string(._SYSTEMD_UNIT) ?? string(.SYSLOG_IDENTIFIER) ?? "kernel",
      "host": .host,
      "role": "${role}",
      "environment": "${environment}"
    }
    if sim != null {
      .sim_report = sim
    }
  '';
in
{
  secret.creds = {
    type = "directory";
    path = credentials;
    remove_trailing_whitespace = true;
  };

  sources.journal.type = "journald";

  transforms.scrub = {
    type = "remap";
    inputs = [ "journal" ];
    source = vrl;
  };

  sinks.better_stack = {
    type = "http";
    inputs = [ "scrub" ];
    method = "post";
    uri = "https://${host}/";
    encoding.codec = "json";
    compression = "gzip";
    auth = {
      strategy = "bearer";
      token = "SECRET[creds.ingest_token]";
    };
    # Kept on disc while Better Stack is unreachable; the newest are dropped
    # once 256 MiB (Vector's smallest disc buffer) is waiting.
    buffer = {
      type = "disk";
      max_size = 268435488;
      when_full = "drop_newest";
    };
  };
}
