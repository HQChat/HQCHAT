# `hqcat-log-review` on every role: the host's journal, auditd's watches and
# its failed units, summarised for the periodic review in
# docs/runbooks/log-review.md. The logic is in infra/nixos/log-review/.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  review = pkgs.writeShellApplication {
    name = "hqcat-log-review";
    runtimeInputs = [
      pkgs.audit
      pkgs.coreutils
      pkgs.gnugrep
      pkgs.gnused
      pkgs.jq
      pkgs.systemd
    ];
    # Interpolated, so the file is copied into the store and the closure.
    runtimeEnv.HQCAT_LOG_REVIEW_JQ = "${../log-review/review.jq}";
    text = builtins.readFile ../log-review/hqcat-log-review.sh;
  };
in
lib.mkIf (config.hqcat.role != "base") {
  environment.systemPackages = [ review ];
}
