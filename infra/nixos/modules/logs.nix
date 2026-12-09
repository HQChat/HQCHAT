# Log shipping (docs/runbooks/logs.md): every role's journal — the services,
# the system, the kernel and auditd — goes to Better Stack through Vector,
# with public addresses replaced by pseudonyms (./logs-vector.nix). The journal
# on the host keeps everything as it was.
#
# It runs where the environment names an ingesting host (`logs.host` in
# infra/environments/<name>.json) and the bundle holds `log_ingest_token`.
# The pseudonym key lives in /run only: hqcat-log-key makes a new one at boot
# and at 00:00 UTC, and the old one is deleted with its directory.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.hqcat;
  logs = cfg.environment.logs or null;
  host = if logs == null then null else logs.host or null;
  keyDir = "/run/hqcat-log-key";
in
lib.mkIf (cfg.role != "base" && host != null) {
  systemd.tmpfiles.rules = [ "f ${cfg.secretsDir}/log_ingest_token 0600 root root -" ];
  hqcat.secretConsumers = [ "vector.service" ];

  # auditd's records reach the journal as audisp-syslog lines.
  security.auditd.plugins.syslog.active = true;

  systemd.services.hqcat-log-key = {
    description = "Today's key for the pseudonyms in shipped logs";
    serviceConfig = cfg.rootService // {
      Type = "oneshot";
      RemainAfterExit = true;
      RuntimeDirectory = "hqcat-log-key";
      RuntimeDirectoryMode = "0700";
    };
    path = [ pkgs.coreutils ];
    script = ''
      head -c 32 /dev/urandom | od -An -vtx1 | tr -d ' \n' >${keyDir}/hmac_key
    '';
  };

  # Restarting hqcat-log-key removes its directory, so yesterday's key, and
  # restarts Vector with the new one (PartOf).
  systemd.services.hqcat-log-key-rotate = {
    description = "Replace the log pseudonym key";
    serviceConfig = cfg.rootService // {
      Type = "oneshot";
      ExecStart = "${pkgs.systemd}/bin/systemctl restart hqcat-log-key.service";
    };
  };
  systemd.timers.hqcat-log-key-rotate = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 00:00:00 UTC";
      Unit = "hqcat-log-key-rotate.service";
    };
  };

  services.vector = {
    enable = true;
    journaldAccess = true;
    # The configuration names its secrets, which exist only on the host; it is
    # checked by infra/nixos/tests/logs.nix instead.
    validateConfig = false;
    settings = import ./logs-vector.nix {
      inherit host;
      inherit (cfg) role;
      environment = cfg.environment.name;
      credentials = "/run/credentials/vector.service";
    };
  };

  systemd.services.vector = {
    requires = [ "hqcat-log-key.service" ];
    after = [ "hqcat-log-key.service" ];
    partOf = [ "hqcat-log-key.service" ];
    unitConfig.ConditionFileNotEmpty = "${cfg.secretsDir}/log_ingest_token";
    serviceConfig =
      builtins.removeAttrs cfg.hardenedService [
        "DynamicUser"
        "Restart"
        "RestartSec"
      ]
      // {
        LoadCredential = [
          "ingest_token:${cfg.secretsDir}/log_ingest_token"
          "hmac_key:${keyDir}/hmac_key"
        ];
        # Reads the journal and sends HTTPS; it binds no port.
        AmbientCapabilities = lib.mkForce "";
        MemoryMax = "256M";
      };
  };
}
