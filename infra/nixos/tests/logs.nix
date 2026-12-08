# `vector test` over the log shipper's transform (modules/logs-vector.nix),
# with a fixed pseudonym key so the expected pseudonyms can be written down:
#
#   printf '%s' 203.0.113.7 | openssl dgst -sha256 -hmac <key>   → 6b5672f539a8…
#
#   nix build .#checks.<system>.logs
{ pkgs }:
let
  key = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
  creds = pkgs.runCommand "log-test-credentials" { } ''
    mkdir $out
    printf '%s' ${key} >$out/hmac_key
    printf '%s' test-token >$out/ingest_token
  '';
  settings = import ../modules/logs-vector.nix {
    role = "app";
    environment = "test";
    host = "ingest.example.test";
    credentials = "${creds}";
  };

  event = fields: {
    insert_at = "scrub";
    type = "log";
    log_fields = fields;
  };
  check = name: fields: source: {
    inherit name;
    inputs = [ (event fields) ];
    outputs = [
      {
        extract_from = "scrub";
        conditions = [
          {
            type = "vrl";
            inherit source;
          }
        ];
      }
    ];
  };

  tests = [
    (check "a public IPv4 address becomes its pseudonym"
      {
        message = "Accepted publickey for root from 203.0.113.7 port 50022 ssh2";
        _SYSTEMD_UNIT = "sshd.service";
        PRIORITY = "6";
      }
      ''
        assert_eq!(.message, "Accepted publickey for root from ip-6b5672f539a8 port 50022 ssh2")
        assert_eq!(.unit, "sshd.service")
        assert_eq!(.level, "info")
      ''
    )
    (check "a public IPv6 address becomes its pseudonym; times and MACs do not"
      {
        message = "[auth] repeated failed proofs from ip=2001:db8::1 at 12:30:45 via aa:bb:cc:dd:ee:ff";
        _SYSTEMD_UNIT = "hqcat-server.service";
        PRIORITY = "4";
      }
      ''
        assert_eq!(.message, "[auth] repeated failed proofs from ip=ip-d36952843594 at 12:30:45 via aa:bb:cc:dd:ee:ff")
        assert_eq!(.level, "warn")
      ''
    )
    (check "addresses inside our own networks stay"
      {
        message = "wg0: peer 10.200.0.2 handshake; pool at 10.110.0.5:25061";
        SYSLOG_IDENTIFIER = "kernel";
        PRIORITY = "5";
      }
      ''
        assert_eq!(.message, "wg0: peer 10.200.0.2 handshake; pool at 10.110.0.5:25061")
        assert_eq!(.unit, "kernel")
        assert_eq!(.level, "notice")
      ''
    )
    (check "only the chosen fields leave the host"
      {
        message = "started";
        _SYSTEMD_UNIT = "hqcat-bot.service";
        _CMDLINE = "/nix/store/x/bin/hqcat-bot --seed-file /run/credentials/x";
        _PID = "4242";
        _BOOT_ID = "0123456789abcdef";
        host = "app-1";
      }
      ''
        assert_eq!(keys(.), ["dt", "environment", "host", "level", "message", "role", "unit"])
        assert_eq!(.role, "app")
        assert_eq!(.environment, "test")
        assert_eq!(.host, "app-1")
      ''
    )
    (check "a sim report line carries its fields for the dashboard"
      {
        message = ''[sim] report {"pingsSent":4,"ms_rtt_hqn_online_p95":300,"hour":"2026-12-08T13:00:00.000Z","sim":"all","windowMs":3600000,"uptimePct":99.5}'';
        _SYSTEMD_UNIT = "hqcat-sim.service";
        PRIORITY = "6";
      }
      ''
        assert_eq!(.sim_report.sim, "all")
        assert_eq!(.sim_report.uptimePct, 99.5)
        assert_eq!(.sim_report.ms_rtt_hqn_online_p95, 300)
        assert_eq!(.sim_report.hour, "2026-12-08T13:00:00.000Z")
      ''
    )
    (check "a malformed sim report line ships as text alone"
      {
        message = "[sim] report {not json";
        _SYSTEMD_UNIT = "hqcat-sim.service";
      }
      ''
        assert!(!exists(.sim_report))
        assert_eq!(.message, "[sim] report {not json")
      ''
    )
  ];

  json = pkgs.writeText "vector-logs-test.json" (builtins.toJSON (settings // { inherit tests; }));
in
pkgs.runCommand "vector-logs-test" { nativeBuildInputs = [ pkgs.vector ]; } ''
  vector validate --no-environment ${json}
  vector test ${json}
  touch $out
''
